/* =====================================================================
   ROTAS · monta a sequência de abastecimento mais barata em uma rota fixa
   ---------------------------------------------------------------------
   Usa o que o index.html já carregou: sb, A/D (postos com último preço
   APROVADO em d.u), $, esc, f, NM, PR, vende.
   Passos:
   1. A rota tem cidades em ordem. O caminho pela estrada vem do OSRM
      (router.project-osrm.org, gratuito e sem chave) e fica salvo na rota.
   2. Postos a até `desvio_km` da estrada, com preço aprovado do combustível
      nos últimos `dias_preco` dias, viram candidatos, com o km em que ficam.
   3. A escolha minimiza Σ preço × km rodado com aquele combustível,
      sem passar de `km_max` entre abastecimentos (o caminhão sai de tanque
      cheio). Postos obrigatórios (ex.: matriz) sempre entram.
   ===================================================================== */
(function(){
"use strict";
let PEND=new Map(),ROTAS=[],ROTA_SEL=null,ROTA_CAND=[],ROTA_MARC=new Set(),ED=null,MUN_CACHE=new Map(),ROTA_IA=null;
const OSRM="https://router.project-osrm.org/route/v1/driving/";
const KM_PONTOS=2; // um ponto do caminho a cada ~2 km
const semAc=s=>String(s??"").normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase().trim();
const up=s=>String(s??"").toLocaleUpperCase("pt-BR");
const num=v=>Number(String(v).replace(",","."));

/* ---------- geometria ---------- */
const R=6371;
function km(a,b){const r=Math.PI/180,dLa=(b[0]-a[0])*r,dLo=(b[1]-a[1])*r,s=Math.sin(dLa/2)**2+Math.cos(a[0]*r)*Math.cos(b[0]*r)*Math.sin(dLo/2)**2;return 2*R*Math.asin(Math.min(1,Math.sqrt(s)))}
// distância de p ao segmento a-b (aproximação plana local), devolve {d, t}
function distSeg(p,a,b){const c=Math.cos(p[0]*Math.PI/180),X=q=>[(q[1]-p[1])*111.32*c,(q[0]-p[0])*110.57],A2=X(a),B2=X(b),vx=B2[0]-A2[0],vy=B2[1]-A2[1],L=vx*vx+vy*vy;let t=L?-(A2[0]*vx+A2[1]*vy)/L:0;t=Math.max(0,Math.min(1,t));const x=A2[0]+t*vx,y=A2[1]+t*vy;return {d:Math.hypot(x,y),t}}
function reamostrar(coords){ // coords [[lat,lng]...] → pontos a cada ~KM_PONTOS km
 if(!coords.length)return [];const out=[coords[0]];let acc=0;
 for(let i=1;i<coords.length;i++){acc+=km(coords[i-1],coords[i]);if(acc>=KM_PONTOS||i===coords.length-1){out.push(coords[i].map(v=>Math.round(v*1e5)/1e5));acc=0}}
 return out}
function retaEntre(paradas){ // sem OSRM: linhas retas entre as cidades, com pontos a cada 2 km
 const out=[];for(let i=0;i<paradas.length-1;i++){const a=[paradas[i].lat,paradas[i].lng],b=[paradas[i+1].lat,paradas[i+1].lng],n=Math.max(1,Math.ceil(km(a,b)/KM_PONTOS));for(let k=0;k<n;k++)out.push([a[0]+(b[0]-a[0])*k/n,a[1]+(b[1]-a[1])*k/n])}
 const z=paradas[paradas.length-1];out.push([z.lat,z.lng]);return out.map(p=>p.map(v=>Math.round(v*1e5)/1e5))}
function comprimento(g){let s=0;for(let i=1;i<g.length;i++)s+=km(g[i-1],g[i]);return s}
async function caminhoGoogle(paradas){
 const {data,error}=await sb.functions.invoke("google-maps",{body:{acao:"caminho",paradas:paradas.map(p=>({lat:p.lat,lng:p.lng}))}});
 if(error||data?.erro||!data?.coords?.length)throw new Error(data?.erro||error?.message||"sem caminho");
 return {geometria:reamostrar(data.coords),distancia_km:Math.round((data.distancia_m||0)/1000)||null,fonte_caminho:"google"};
}
async function calcularCaminho(paradas){
 try{const c=await caminhoGoogle(paradas);if(!c.distancia_km)c.distancia_km=Math.round(comprimento(c.geometria));return c}
 catch(e){console.warn("Google Maps indisponível, usando OSRM",e)}
 const pts=paradas.map(p=>`${p.lng},${p.lat}`).join(";");
 try{
  const ctl=new AbortController(),to=setTimeout(()=>ctl.abort(),20000);
  const r=await fetch(`${OSRM}${pts}?overview=full&geometries=geojson`,{signal:ctl.signal});clearTimeout(to);
  const j=await r.json();if(j.code!=="Ok"||!j.routes?.length)throw new Error(j.message||j.code||"sem rota");
  const g=reamostrar(j.routes[0].geometry.coordinates.map(([lng,lat])=>[lat,lng]));
  return {geometria:g,distancia_km:Math.round(j.routes[0].distance/1000),fonte_caminho:"osrm"};
 }catch(e){
  console.warn("OSRM indisponível, usando linha reta",e);
  const g=retaEntre(paradas);return {geometria:g,distancia_km:Math.round(comprimento(g)*1.25),fonte_caminho:"reta"};
 }}
// posição de um ponto no caminho: km desde o início e distância até a estrada
function projetar(p,g,acum){let best={d:1e9,km:0};for(let i=1;i<g.length;i++){const s=distSeg(p,g[i-1],g[i]);if(s.d<best.d)best={d:s.d,km:acum[i-1]+(acum[i]-acum[i-1])*s.t}}return best}

/* ---------- candidatos e escolha ---------- */
const precoInfo=(d,prod)=>d.u?.[prod]?{valor:Number(d.u[prod].valor),em:d.u[prod].enviado_em}:null;
function candidatos(r){
 const g=r.geometria||[];if(g.length<2)return [];
 const acum=[0];for(let i=1;i<g.length;i++)acum.push(acum[i-1]+km(g[i-1],g[i]));
 const escala=r.distancia_km&&acum[acum.length-1]?r.distancia_km/acum[acum.length-1]:1; // ajusta ao km real da estrada
 const limite=Date.now()-r.dias_preco*864e5,fixos=new Set(r.postos_fixos||[]);
 const out=[];
 D.forEach(d=>{
  if(d.latitude==null||d.longitude==null)return;
  const fixo=fixos.has(d.id),pi=vende(d,r.produto)?precoInfo(d,r.produto):null;
  const recente=pi&&new Date(pi.em).getTime()>=limite;
  if(!fixo&&!recente)return;
  const pj=projetar([d.latitude,d.longitude],g,acum);
  if(!fixo&&pj.d>r.desvio_km)return;
  out.push({d,km:Math.round(pj.km*escala),desvio:Math.round(pj.d),preco:pi?pi.valor:null,precoEm:pi?pi.em:null,antigo:!!pi&&!recente,fixo});
 });
 return out.sort((a,b)=>a.km-b.km||(a.preco??99)-(b.preco??99));
}
function sugerir(r,cands){
 const comPreco=cands.filter(c=>c.preco!=null),media=comPreco.length?comPreco.reduce((s,c)=>s+c.preco,0)/comPreco.length:6;
 const nos=[{km:0,preco:0,ini:true},...cands.map(c=>({km:c.km,preco:c.preco??media,fixo:c.fixo,c})),{km:r.distancia_km||0,fim:true}];
 const n=nos.length,dp=Array(n).fill(Infinity),ant=Array(n).fill(-1);dp[0]=0;
 for(let j=1;j<n;j++){
  for(let i=j-1;i>=0;i--){
   const gap=Math.max(0,nos[j].km-nos[i].km),exc=Math.max(0,gap-r.km_max);
   const v=dp[i]+nos[i].preco*gap+exc*1000+(nos[j].fim?0:1); // +1 por parada: em empate, menos paradas
   if(v<dp[j]){dp[j]=v;ant[j]=i}
   if(nos[i].fixo)break; // não pode pular um posto obrigatório
  }
 }
 const sel=new Set();for(let k=ant[n-1];k>0;k=ant[k])sel.add(nos[k].c.d.id);
 cands.filter(c=>c.fixo).forEach(c=>sel.add(c.d.id));
 return sel;
}

/* ---------- preço aguardando aprovação mais barato ----------
   Posto sem preço aprovado não entra na rota. Mas se um posto no caminho tem preço AGUARDANDO
   aprovação mais barato que algum posto aprovado escolhido, o gestor vê um aviso para levar
   ao gerente. */
function avisosPendentes(r,sel){
 const g=r.geometria||[];if(g.length<2)return [];
 const acum=[0];for(let i=1;i<g.length;i++)acum.push(acum[i-1]+km(g[i-1],g[i]));
 const escala=r.distancia_km&&acum[acum.length-1]?r.distancia_km/acum[acum.length-1]:1;
 const precos=sel.filter(c=>c.preco!=null).map(c=>c.preco),teto=precos.length?Math.max(...precos):Infinity;
 const out=[];
 D.forEach(d=>{
  if(d.latitude==null||d.longitude==null||!vende(d,r.produto))return;
  const pe=PEND.get(d.id+"|"+r.produto);if(!pe||!(pe.valor<teto))return;
  const ap=precoInfo(d,r.produto);if(ap&&pe.valor>=ap.valor)return; // só avisa se o novo preço for mais barato que o aprovado dele
  const pj=projetar([d.latitude,d.longitude],g,acum);if(pj.d>r.desvio_km)return;
  out.push({d,km:Math.round(pj.km*escala),valor:pe.valor,em:pe.em,aprovado:ap?ap.valor:null});
 });
 return out.sort((a,b)=>a.valor-b.valor);
}
function textoAvisoGerente(r,avs,sel){
 const ref=sel.filter(c=>c.preco!=null);
 let t=`Preço aguardando aprovação mais barato na rota ${up(r.nome)} (${NM[r.produto]}):\n`;
 avs.forEach(a=>{t+=`\n• ${a.d.nome} (${a.d.cidade||""}${a.d.uf?" - "+a.d.uf:""}): R$ ${f(a.valor)}, enviado em ${fmtSP(a.em)}${a.aprovado!=null?` (aprovado hoje: R$ ${f(a.aprovado)})`:" (ainda sem preço aprovado)"}`});
 if(ref.length)t+=`\n\nPostos aprovados usados na rota: ${ref.map(c=>`${c.d.nome} R$ ${f(c.preco)}`).join("; ")}.`;
 return t+"\n\nSe aprovar, o posto pode entrar na rota.";
}

/* ---------- mensagem ---------- */
const linkRota=r=>r.maps_url||("https://www.google.com/maps/dir/"+(r.paradas||[]).map(p=>encodeURIComponent(`${p.nome}, ${p.uf}`)).join("/"));
function linkPosto(d){
 if(d.maps_url)return d.maps_url;
 if(d.local_fonte==="manual"&&d.latitude!=null)return `https://www.google.com/maps?q=${d.latitude},${d.longitude}`;
 return "https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(`${d.nome} ${d.cidade||""} ${d.uf||""}`.trim());
}
function mensagem(r,sel,comPreco){
 let t=`ROTA - ${up(r.nome)}\n(${linkRota(r)})\n\n\nABASTECIMENTO ⛽👇🏽\n`;
 sel.forEach((c,i)=>{const d=c.d;t+=`\n${i+1} ABASTECIMENTO: ${up(d.cidade||"")}${d.uf?" - "+d.uf:""} ( ${up(d.nome)} - ${linkPosto(d)} )${comPreco&&c.preco!=null?`\n   ${NM[r.produto]}: R$ ${f(c.preco)}`:""}\n\n`});
 return t.trimEnd()+"\n";
}

/* ---------- carregar / desenhar ---------- */
async function rotasCarregar(){
 const [{data,error},pd]=await Promise.all([sb.from("rotas").select("*").eq("ativo",true).order("nome"),
  sb.from("precos").select("posto_id,produto,valor,enviado_em").eq("status","aguardando").order("enviado_em",{ascending:false}).limit(2000)]);
 PEND=new Map();(pd?.data||[]).forEach(p=>{const k=p.posto_id+"|"+p.produto;if(!PEND.has(k))PEND.set(k,{valor:Number(p.valor),em:p.enviado_em})}); // o mais recente de cada posto/produto
 if(error){$("rotaErr").textContent="Não foi possível carregar as rotas: "+error.message;ROTAS=[];}else{$("rotaErr").textContent="";ROTAS=data||[];}
 const semLocal=D.filter(d=>d.latitude==null||d.longitude==null);
 $("rotaSemLocal").hidden=!semLocal.length;
 $("rotaSemLocal").innerHTML=semLocal.length?`<b>${semLocal.length} ${semLocal.length===1?"posto está":"postos estão"} sem localização</b> e não ${semLocal.length===1?"entra":"entram"} nas rotas. Corrija a cidade ou informe a posição em Postos → Editar cadastro.<details><summary>Ver quais</summary>${semLocal.map(d=>`${esc(d.nome)} · ${esc(d.cidade||"sem cidade")}${d.uf?" - "+esc(d.uf):""}`).join("<br>")}</details>`:"";
 if(ROTA_SEL&&!ROTAS.some(r=>r.id===ROTA_SEL))ROTA_SEL=null;
 if(!ROTA_SEL&&ROTAS.length)ROTA_SEL=ROTAS[0].id;
 rotasLista();rotaDetalhe(true);
}
function rotasLista(){
 $("rotaLista").innerHTML=ROTAS.length?ROTAS.map(r=>`<button type="button" class="ro-item" data-rota="${r.id}" aria-pressed="${r.id===ROTA_SEL}"><b>${esc(r.nome)}</b><span>${(r.paradas||[]).map(p=>esc(p.nome)).join(" → ")}</span><small>${r.distancia_km?r.distancia_km+" km · ":""}${NM[r.produto]}</small></button>`).join(""):`<div class="aviso-vazio"><b>Nenhuma rota cadastrada</b><span>Clique em "+ Nova rota" para começar.</span></div>`;
 document.querySelectorAll("[data-rota]").forEach(b=>b.onclick=()=>{ROTA_SEL=b.dataset.rota;rotasLista();rotaDetalhe(true)});
}
function rotaDetalhe(novaSugestao){
 const r=ROTAS.find(x=>x.id===ROTA_SEL),box=$("rotaDet");
 if(!r){box.innerHTML="";return}
 if(!(r.geometria?.length>1)){caminhoAutomatico(r,box);return}
 ROTA_CAND=candidatos(r);
 if(novaSugestao){ROTA_MARC=sugerir(r,ROTA_CAND);ROTA_IA=null}
 const ia=ROTA_IA&&ROTA_IA.rota===r.id?ROTA_IA:null;
 const sel=ROTA_CAND.filter(c=>ROTA_MARC.has(c.d.id));
 let prev=0,trechos=[],longo=0,litros=0,custo=0;
 sel.forEach((c,i)=>{const gap=c.km-prev;trechos.push(gap);if(gap>r.km_max)longo++;prev=c.km});
 const fim=(r.distancia_km||0)-prev;if(fim>r.km_max)longo++;
 sel.forEach((c,i)=>{const prox=(sel[i+1]?.km??r.distancia_km)-c.km;if(c.preco!=null){custo+=c.preco*prox;litros+=prox}});
 const medio=litros?custo/litros:null;
 const avs=avisosPendentes(r,sel);
 let comPreco=false;try{comPreco=localStorage.getItem("agtlog-rota-preco")==="1"}catch(e){}
 const linhas=ROTA_CAND.map(c=>{const on=ROTA_MARC.has(c.d.id),i=sel.indexOf(c);return `<tr class="${on?"ro-on":""}"><td><input type="checkbox" data-rc="${c.d.id}" ${on?"checked":""} ${c.fixo?"disabled title=\"Posto obrigatório desta rota\"":""} aria-label="Usar ${esc(c.d.nome)}"></td><td class="n">${on?`<b>${i+1}º</b>`:""}</td><td class="n">${c.km} km</td><td>${esc(c.d.nome)}${c.fixo?' <span class="pill aprov">Obrigatório</span>':""}<br><span class="old">${esc(c.d.cidade||"")}${c.d.uf?" - "+esc(c.d.uf):""}${c.desvio>2?` · ${c.desvio} km da estrada`:""}${c.d.local_fonte==="cidade"?" · posição da cidade":""}</span></td><td class="n">${c.preco!=null?`R$ ${f(c.preco)}`:'<span class="av">sem preço</span>'}${c.precoEm?`<br><span class="old" style="font-size:11px">aprov. ${fmtSP(c.precoEm)}</span>`:""}${c.antigo?'<br><span class="av">preço antigo</span>':""}</td></tr>`}).join("");
 box.innerHTML=`
 <div class="ro-head"><div><h2>${esc(r.nome)}</h2><p class="old">${(r.paradas||[]).map(p=>`${esc(p.nome)} - ${esc(p.uf)}`).join(" → ")}</p></div>
  <div class="ro-acoes"><button class="btn sm secondary" id="rotaEditar">Editar rota</button><button class="btn sm secondary" id="rotaRefazer">Voltar à sugestão por regra</button></div></div>
 <div class="ro-ia"><div class="ro-ia-linha"><input id="rotaPedido" placeholder="Pedido para a IA (opcional), ex.: evite postos com preço de mais de 15 dias" value="${esc(ia?.pedido||"")}" aria-label="Pedido para a IA"><button class="btn" id="rotaIA">✨ Escolher com IA</button></div>
  ${ia?.carregando?`<p class="old">A IA está analisando os preços dos postos no caminho…</p>`:""}
  ${ia?.erro?`<p class="erro">${esc(ia.erro)}</p>`:""}
  ${ia?.justificativa?`<p class="ro-ia-just"><b>Escolha da IA:</b> ${esc(ia.justificativa)}</p>`:""}
  ${ia?.alertas?.length?`<ul class="ro-ia-alertas">${ia.alertas.map(a=>`<li>${esc(a)}</li>`).join("")}</ul>`:""}
 </div>
 <div class="ro-resumo">
  <span>Distância<b>${r.distancia_km??"—"} km</b></span>
  <span>Combustível<b>${NM[r.produto]}</b></span>
  <span>Máx. entre abastecimentos<b>${r.km_max} km</b></span>
  <span>Paradas escolhidas<b>${sel.length}</b></span>
  <span>Preço médio no trajeto<b>${medio!=null?"R$ "+f(medio):"—"}</b></span>
 </div>
 ${r.fonte_caminho==="reta"?`<p class="nota ro-alerta">O caminho pela estrada não pôde ser calculado e foi usada uma linha reta entre as cidades. Clique em "Editar rota" e salve de novo para tentar outra vez.</p>`:""}
 ${avs.length?`<div class="nota ro-alerta ro-pend"><b>${avs.length===1?"1 posto no caminho tem":avs.length+" postos no caminho têm"} preço aguardando aprovação mais barato que os aprovados desta rota.</b> ${avs.length===1?"Ele não entra":"Eles não entram"} na rota até o gerente aprovar. Avise o gerente.<ul>${avs.map(a=>`<li>${esc(a.d.nome)} · ${esc(a.d.cidade||"")}${a.d.uf?" - "+esc(a.d.uf):""} · km ${a.km}: <b>R$ ${f(a.valor)}</b> aguardando${a.aprovado!=null?` (aprovado: R$ ${f(a.aprovado)})`:""}</li>`).join("")}</ul><button class="btn sm secondary" id="rotaAvisoGer">Copiar aviso para o gerente</button></div>`:""}
 ${longo?`<p class="nota ro-alerta">Atenção: ${longo===1?"há 1 trecho":"há "+longo+" trechos"} com mais de ${r.km_max} km sem abastecer. Marque outro posto ou aumente o limite da rota.</p>`:""}
 ${!ROTA_CAND.length?`<p class="nota ro-alerta">Nenhum posto com preço de ${NM[r.produto]} aprovado nos últimos ${r.dias_preco} dias fica a até ${r.desvio_km} km desta rota.</p>`:""}
 <div class="ro-grid">
  <div><h3>Postos no caminho <span class="old">(${ROTA_CAND.length})</span></h3><p class="old" style="margin-top:0">Marcados = ${ia?.justificativa?"escolha da IA":"sugestão mais barata pela regra"}. Marque ou desmarque para ajustar.</p>
   <div class="scroll"><table class="ro-tab"><thead><tr><th></th><th class="n">Ordem</th><th class="n">Km</th><th>Posto</th><th class="n">${NM[r.produto]}</th></tr></thead><tbody>${linhas||'<tr><td colspan="5" class="old" style="padding:16px;text-align:center">Nenhum posto encontrado.</td></tr>'}</tbody></table></div></div>
  <div><h3>Mensagem</h3>
   <label class="ck"><input type="checkbox" id="rotaComPreco" ${comPreco?"checked":""}> Incluir o preço na mensagem</label>
   <textarea id="rotaMsg" rows="16" spellcheck="false"></textarea>
   <div class="bar" style="margin:10px 0 0"><button class="btn" id="rotaCopiar">Copiar mensagem</button><a class="btn sm secondary" id="rotaWa" target="_blank" rel="noopener">Abrir no WhatsApp</a></div></div>
 </div>`;
 const m=mensagem(r,sel,comPreco);$("rotaMsg").value=m;$("rotaWa").href="https://wa.me/?text="+encodeURIComponent(m);
 document.querySelectorAll("[data-rc]").forEach(ch=>ch.onchange=()=>{ch.checked?ROTA_MARC.add(ch.dataset.rc):ROTA_MARC.delete(ch.dataset.rc);rotaDetalhe(false)});
 $("rotaComPreco").onchange=e=>{try{localStorage.setItem("agtlog-rota-preco",e.target.checked?"1":"0")}catch(x){}rotaDetalhe(false)};
 $("rotaCopiar").onclick=async e=>{const b=e.currentTarget,v=$("rotaMsg").value;try{await navigator.clipboard.writeText(v);b.textContent="Copiada!"}catch{$("rotaMsg").select();document.execCommand("copy");b.textContent="Copiada!"}setTimeout(()=>b.textContent="Copiar mensagem",1500)};
 if(avs.length)$("rotaAvisoGer").onclick=async e=>{const b=e.currentTarget,v=textoAvisoGerente(r,avs,sel);try{await navigator.clipboard.writeText(v)}catch{}b.textContent="Copiado! Cole no WhatsApp do gerente";setTimeout(()=>b.textContent="Copiar aviso para o gerente",2500)};
 $("rotaEditar").onclick=()=>rotaEditor(r);
 $("rotaRefazer").onclick=()=>rotaDetalhe(true);
 $("rotaIA").onclick=()=>rotaComIA(r);
}
// rota cadastrada sem caminho (ex.: criada direto no banco): calcula ao abrir e salva
const CALCULANDO=new Set();
async function caminhoAutomatico(r,box){
 box.innerHTML=`<div class="ro-head"><div><h2>${esc(r.nome)}</h2><p class="old">Calculando o caminho pela estrada… isso leva alguns segundos e só acontece uma vez.</p></div></div>`;
 if(CALCULANDO.has(r.id))return;CALCULANDO.add(r.id);
 try{
  if((r.paradas||[]).length<2)throw new Error("a rota precisa de pelo menos 2 cidades");
  const c=await calcularCaminho(r.paradas);
  const {data,error}=await sb.from("rotas").update(c).eq("id",r.id).select().single();
  if(error)throw error;
  Object.assign(r,data);
 }catch(e){
  if(ROTA_SEL===r.id)box.innerHTML=`<p class="erro">Não foi possível calcular o caminho: ${esc(e.message||e)}. Clique em "Editar rota" e salve para tentar de novo.</p><button class="btn sm secondary" id="rotaEditar">Editar rota</button>`;
  const b=$("rotaEditar");if(b)b.onclick=()=>rotaEditor(r);
  CALCULANDO.delete(r.id);return;
 }
 CALCULANDO.delete(r.id);
 rotasLista();if(ROTA_SEL===r.id)rotaDetalhe(true);
}
async function rotaComIA(r){
 const pedido=$("rotaPedido").value.trim(),sugestao=[...sugerir(r,ROTA_CAND)];
 ROTA_IA={rota:r.id,pedido,carregando:true};rotaDetalhe(false);$("rotaIA").disabled=true;
 try{
  const {data,error}=await sb.functions.invoke("rotas-ia",{body:{rota_id:r.id,pedido,sugestao,candidatos:ROTA_CAND.map(c=>({posto_id:c.d.id,km:c.km,desvio_km:c.desvio,fixo:c.fixo}))}});
  if(error){let m=error.message;try{const b=await error.context?.json?.();if(b?.erro)m=b.erro}catch(e){}throw new Error(m)}
  if(data?.erro)throw new Error(data.erro);
  ROTA_MARC=new Set(data.paradas||[]);ROTA_IA={rota:r.id,pedido,justificativa:data.justificativa||"Sem explicação.",alertas:data.alertas||[]};
 }catch(e){ROTA_IA={rota:r.id,pedido,erro:"A IA não respondeu: "+(e.message||e)+". A sugestão por regra continua valendo."}}
 if(ROTA_SEL===r.id)rotaDetalhe(false);
}

/* ---------- editor ---------- */
async function buscarCidades(txt){
 const q=semAc(txt).replace(/\s*-\s*[a-z]{2}$/,"");if(q.length<2)return [];
 if(MUN_CACHE.has(q))return MUN_CACHE.get(q);
 const {data}=await sb.from("municipios").select("nome,uf,latitude,longitude").ilike("nome_busca",q.replace(/[%_]/g,"")+"%").order("nome").limit(20);
 MUN_CACHE.set(q,data||[]);return data||[];
}
function rotaEditor(r){
 ED={id:r?.id||null,nome:r?.nome||"",maps_url:r?.maps_url||"",paradas:JSON.parse(JSON.stringify(r?.paradas||[])),produto:r?.produto||"s10",km_max:r?.km_max??500,desvio_km:r?.desvio_km??20,dias_preco:r?.dias_preco??30,postos_fixos:[...(r?.postos_fixos||[])],observacao:r?.observacao||"",orig:r||null};
 $("reT").textContent=r?"Editar rota":"Nova rota";
 $("reNome").value=ED.nome;$("reMaps").value=ED.maps_url;$("reProd").value=ED.produto;$("reKm").value=ED.km_max;$("reDesvio").value=ED.desvio_km;$("reDias").value=ED.dias_preco;$("reObs").value=ED.observacao;
 $("reCidade").value="";$("reE").textContent="";$("reExcluir").hidden=!r;
 $("reFixo").innerHTML=`<option value="">Escolha um posto…</option>`+UF.map(u=>`<optgroup label="${u}">${D.filter(d=>(d.uf||"—")===u).map(d=>`<option value="${d.id}">${esc(d.nome)} · ${esc(d.cidade||"")}</option>`).join("")}</optgroup>`).join("");
 reDesenhar();$("dlgRota").showModal();
}
function reDesenhar(){
 $("reParadas").innerHTML=ED.paradas.length?ED.paradas.map((p,i)=>`<li><span class="ro-n">${i+1}</span><span>${esc(p.nome)} - ${esc(p.uf)}</span><button type="button" class="btn sm secondary" data-pu="${i}" ${i===0?"disabled":""} aria-label="Subir">↑</button><button type="button" class="btn sm secondary" data-pd="${i}" ${i===ED.paradas.length-1?"disabled":""} aria-label="Descer">↓</button><button type="button" class="btn sm secondary" data-px="${i}" aria-label="Tirar">✕</button></li>`).join(""):`<li class="old">Nenhuma cidade ainda. Comece pela origem.</li>`;
 const mv=(i,j)=>{const t=ED.paradas[i];ED.paradas[i]=ED.paradas[j];ED.paradas[j]=t;reDesenhar()};
 document.querySelectorAll("[data-pu]").forEach(b=>b.onclick=()=>mv(+b.dataset.pu,+b.dataset.pu-1));
 document.querySelectorAll("[data-pd]").forEach(b=>b.onclick=()=>mv(+b.dataset.pd,+b.dataset.pd+1));
 document.querySelectorAll("[data-px]").forEach(b=>b.onclick=()=>{ED.paradas.splice(+b.dataset.px,1);reDesenhar()});
 $("reFixos").innerHTML=ED.postos_fixos.map(id=>{const d=A.find(x=>x.id===id);return `<span class="ro-chip">${d?esc(d.nome)+" · "+esc(d.cidade||""):"posto removido"}<button type="button" data-fx="${id}" aria-label="Tirar">✕</button></span>`}).join("")||'<span class="old">Nenhum.</span>';
 document.querySelectorAll("[data-fx]").forEach(b=>b.onclick=()=>{ED.postos_fixos=ED.postos_fixos.filter(x=>x!==b.dataset.fx);reDesenhar()});
}
let reTimer=null;
$("reCidade").oninput=()=>{clearTimeout(reTimer);reTimer=setTimeout(async()=>{const l=await buscarCidades($("reCidade").value);$("reCidades").innerHTML=l.map(m=>`<option value="${esc(m.nome)} - ${m.uf}">`).join("")},250)};
async function reAdicionar(){
 const v=$("reCidade").value.trim();if(!v)return;
 const mt=v.match(/^(.*?)\s*-\s*([A-Za-z]{2})$/),nome=semAc(mt?mt[1]:v),uf=mt?mt[2].toUpperCase():"";
 const l=await buscarCidades(mt?mt[1]:v),m=l.find(x=>semAc(x.nome)===nome&&(!uf||x.uf===uf));
 if(!m){$("reE").textContent=`Cidade "${v}" não encontrada. Escolha uma opção da lista, no formato Cidade - UF.`;return}
 if(!uf&&l.filter(x=>semAc(x.nome)===nome).length>1){$("reE").textContent=`Existe mais de uma "${m.nome}". Escolha da lista com a UF.`;return}
 ED.paradas.push({nome:m.nome,uf:m.uf,lat:m.latitude,lng:m.longitude});$("reCidade").value="";$("reE").textContent="";reDesenhar();$("reCidade").focus();
}
$("reAdd").onclick=reAdicionar;
$("reCidade").onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();reAdicionar()}};
$("reFixoAdd").onclick=()=>{const id=$("reFixo").value;if(id&&!ED.postos_fixos.includes(id)){ED.postos_fixos.push(id);reDesenhar()}};
$("reNo").onclick=()=>$("dlgRota").close();
$("reOk").onclick=async()=>{
 const b=$("reOk"),o={nome:$("reNome").value.trim(),maps_url:$("reMaps").value.trim()||null,produto:$("reProd").value,km_max:parseInt($("reKm").value,10),desvio_km:parseInt($("reDesvio").value,10),dias_preco:parseInt($("reDias").value,10),postos_fixos:ED.postos_fixos,observacao:$("reObs").value.trim()||null,paradas:ED.paradas};
 if(!o.nome){$("reE").textContent="Dê um nome para a rota.";return}
 if(o.paradas.length<2){$("reE").textContent="Coloque pelo menos a cidade de origem e a de destino.";return}
 if(!(o.km_max>=50&&o.km_max<=3000)){$("reE").textContent="O máximo entre abastecimentos deve ficar entre 50 e 3.000 km.";return}
 if(!(o.desvio_km>=1&&o.desvio_km<=200)){$("reE").textContent="A distância da estrada deve ficar entre 1 e 200 km.";return}
 if(!(o.dias_preco>=1&&o.dias_preco<=365)){$("reE").textContent="Os dias do preço devem ficar entre 1 e 365.";return}
 if(o.maps_url&&!/^https?:\/\//i.test(o.maps_url)){$("reE").textContent="O link do Maps deve começar com https://";return}
 b.disabled=true;
 try{
  const mudou=!ED.orig||!ED.orig.geometria||ED.orig.fonte_caminho==="reta"||JSON.stringify(ED.orig.paradas.map(p=>[p.lat,p.lng]))!==JSON.stringify(o.paradas.map(p=>[p.lat,p.lng]));
  if(mudou){b.textContent="Calculando o caminho…";Object.assign(o,await calcularCaminho(o.paradas))}
  b.textContent="Salvando…";
  const q=ED.id?sb.from("rotas").update(o).eq("id",ED.id).select().single():sb.from("rotas").insert(o).select().single();
  const {data,error}=await q;if(error)throw error;
  ROTA_SEL=data.id;$("dlgRota").close();await rotasCarregar();
 }catch(e){$("reE").textContent="Erro ao salvar: "+(e.message||e)}
 finally{b.disabled=false;b.textContent="Salvar"}
};
$("reExcluir").onclick=async()=>{
 if(!ED?.id)return;
 if(!confirm(`Tirar a rota "${ED.nome}" da lista?\n\nEla fica guardada no banco como inativa e pode ser recuperada.`))return;
 const {error}=await sb.from("rotas").update({ativo:false}).eq("id",ED.id);
 if(error){$("reE").textContent="Erro: "+error.message;return}
 ROTA_SEL=null;$("dlgRota").close();await rotasCarregar();
};
$("rotaNova").onclick=()=>rotaEditor(null);

/* ---------- localizar postos no Google ---------- */
let G_RES=new Map(),G_BUSCANDO=false;
const gLista=()=>A.filter(d=>d.ativo!==false&&($("gTodos").checked||!d.maps_url)).sort((a,b)=>(a.latitude==null?0:1)-(b.latitude==null?0:1)||String(a.uf).localeCompare(String(b.uf))||a.nome.localeCompare(b.nome));
function gDesenhar(){
 const L=gLista();
 $("gLista").innerHTML=L.length?L.map(d=>{const r=G_RES.get(d.id);let col='<span class="old">—</span>';
  if(r?.carregando)col='<span class="old">Buscando…</span>';else if(r?.erro)col=`<span class="erro">${esc(r.erro)}</span>`;
  else if(r&&!r.lugares.length)col='<span class="av">Não achou. Cole o link do Maps em Postos → Editar.</span>';
  else if(r)col=`<select data-gsel="${d.id}" aria-label="Resultado para ${esc(d.nome)}">${r.lugares.map((l,i)=>`<option value="${i}" ${i===r.sel?"selected":""}>${esc(l.nome)} · ${esc(l.endereco)}${l.posto?"":" (não é posto?)"}${l.dist!=null?` · ${l.dist} km da cidade`:""}</option>`).join("")}</select>${r.lugares[r.sel]?.maps_url?`<br><a href="${esc(r.lugares[r.sel].maps_url)}" target="_blank" rel="noopener">ver no Maps</a>`:""}`;
  return `<tr><td><input type="checkbox" data-gok="${d.id}" ${r?.ok?"checked":""} ${r?.lugares?.length?"":"disabled"} aria-label="Usar resultado para ${esc(d.nome)}"></td><td><b>${esc(d.nome)}</b><br><span class="old">${esc(d.cidade||"sem cidade")}${d.uf?" - "+esc(d.uf):""}${d.latitude==null?' · <span class="av">sem posição</span>':""}${d.maps_url?" · já tem link":""}</span></td><td>${col}</td></tr>`}).join(""):'<tr><td colspan="3" class="old" style="padding:16px;text-align:center">Todos os postos já têm link do Maps.</td></tr>';
 document.querySelectorAll("[data-gok]").forEach(c=>c.onchange=()=>{const r=G_RES.get(c.dataset.gok);if(r)r.ok=c.checked;gBotoes()});
 document.querySelectorAll("[data-gsel]").forEach(c=>c.onchange=()=>{const r=G_RES.get(c.dataset.gsel);r.sel=+c.value;r.ok=true;gDesenhar()});
 gBotoes();
}
function gBotoes(){const n=[...G_RES.values()].filter(r=>r.ok&&r.lugares?.[r.sel]).length;$("gSalvar").hidden=!n;$("gSalvar").textContent=`Salvar ${n} marcado${n===1?"":"s"}`;$("gBuscar").disabled=G_BUSCANDO}
$("rotaGoogle").onclick=()=>{$("gE").textContent="";gDesenhar();$("dlgGoogle").showModal()};
$("gTodos").onchange=gDesenhar;
$("gNo").onclick=()=>$("dlgGoogle").close();
$("gBuscar").onclick=async()=>{
 const L=gLista().filter(d=>!G_RES.get(d.id)?.lugares);if(!L.length)return;
 if(L.length>20&&!confirm(`Buscar ${L.length} postos no Google?\n\nCada busca conta 1 na cota grátis de 5.000 por mês.`))return;
 G_BUSCANDO=true;$("gE").textContent="";
 for(const d of L){
  if(!$("dlgGoogle").open)break;
  G_RES.set(d.id,{carregando:true});gDesenhar();
  const {data,error}=await sb.functions.invoke("google-maps",{body:{acao:"buscar_posto",nome:d.nome,cidade:d.cidade,uf:d.uf,lat:d.latitude,lng:d.longitude}});
  let msg=data?.erro||null;if(error&&!msg){msg=error.message;try{const b=await error.context?.json?.();if(b?.erro)msg=b.erro}catch(e){}}
  if(msg){G_RES.delete(d.id);$("gE").textContent=msg;break}
  const lugares=(data.lugares||[]).map(l=>({...l,dist:d.latitude!=null?Math.round(km([d.latitude,d.longitude],[l.lat,l.lng])):null}));
  // marca sozinho quando é posto de combustível e fica perto da cidade do cadastro
  const sel=Math.max(0,lugares.findIndex(l=>l.posto&&(l.dist==null||l.dist<=40)));
  const l=lugares[sel],ok=!!l&&l.posto&&(l.dist==null||l.dist<=40)&&d.latitude!=null;
  G_RES.set(d.id,{lugares,sel,ok});gDesenhar();
 }
 G_BUSCANDO=false;gDesenhar();
};
$("gSalvar").onclick=async()=>{
 const b=$("gSalvar"),itens=[...G_RES.entries()].filter(([,r])=>r.ok&&r.lugares?.[r.sel]);if(!itens.length)return;
 b.disabled=true;let ok=0,erros=[];
 for(const [id,r] of itens){const l=r.lugares[r.sel];
  const {error}=await sb.from("postos").update({maps_url:l.maps_url,latitude:l.lat,longitude:l.lng,local_fonte:"manual"}).eq("id",id);
  if(error)erros.push(error.message);else{ok++;G_RES.delete(id)}}
 b.disabled=false;
 $("gE").textContent=erros.length?`${ok} salvos, ${erros.length} com erro: ${erros[0]}`:"";
 if(typeof carregar==="function")await carregar();
 gDesenhar();if(!erros.length&&ok)$("gE").innerHTML=`<span class="cfa-ok">✓ ${ok} posto${ok===1?"":"s"} com posição e link do Google.</span>`;
 await rotasCarregar();
};

// lê a posição de um link do Google Maps ou de um texto "lat, lng"
window.coordsDeTexto=function(t){
 t=String(t||"");let m=t.match(/@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/)||t.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/)||t.match(/[?&](?:q|query|ll)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/)||t.match(/^\s*(-?\d{1,2}[.,]\d+)\s*[,;\s]\s*(-?\d{1,3}[.,]\d+)\s*$/);
 if(!m)return null;const lat=num(m[1]),lng=num(m[2]);
 if(!(lat>=-34&&lat<=6&&lng>=-75&&lng<=-28))return null; // fora do Brasil
 return {lat,lng};
};
window.rotasCarregar=rotasCarregar;
window.rotasRedesenhar=()=>{if(!$("v-rotas").hidden&&ROTA_SEL)rotaDetalhe(false)};
// para testes
window.__rotas={km,candidatos,sugerir,mensagem,reamostrar,retaEntre,avisosPendentes,textoAvisoGerente};
})();
