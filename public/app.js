const $=s=>document.querySelector(s); let state={runs:[],audit:[]};
async function api(url,method='GET',body){const r=await fetch(url,{method,headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});const d=await r.json();if(!r.ok)throw Error(d.error);return d;}
function esc(v=''){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));}
function render(){
  $('#jira').textContent=state.jiraConfigured?'Jira connected':'Jira simulation mode';
  $('#genai').textContent=state.genAiConfigured?`GenAI: ${state.model}`:'Rules fallback — add GenAI key';
  $('#audit').innerHTML=state.audit.length?state.audit.map(a=>`<p><b>${esc(a.type)}</b><br><small>${new Date(a.at).toLocaleString()} · ${esc(a.detail)}</small></p>`).join(''):'No actions yet.';
  const el=$('#workspace');el.innerHTML='';if(!state.runs.length)return;
  const run=state.runs[0],section=document.createElement('section');section.className='card';
  section.innerHTML=`<h2>Approval chat <span class="count">${run.proposals.filter(p=>p.state==='pending').length} awaiting review</span></h2><p class="hint">${esc(run.mode)}. Review every proposed Jira write below.</p>`;
  run.proposals.forEach(p=>section.appendChild(card(run,p)));
  if(run.unclear.length){const u=document.createElement('div');u.className='unclear';u.innerHTML='<h3>Unclear queue</h3>'+run.unclear.map(x=>`<p>${esc(x.text)}<br><small>${esc(x.reason)}</small></p>`).join('');section.appendChild(u)}el.appendChild(section);
}
function card(run,p){const n=$('#proposal').content.firstElementChild.cloneNode(true),q=s=>n.querySelector(s);q('.ticket').textContent=p.ticket;q('.state').textContent=p.state;const parts=[];if(p.transition)parts.push(`Set status to ${p.transition}`);if(p.story_points!=null)parts.push(`set story points to ${p.story_points}`);if(p.team)parts.push(`set team to ${p.team}`);if(p.parent)parts.push(`set parent to ${p.parent}`);if(p.sprint)parts.push(`set sprint to ${p.sprint}`);if(p.comment)parts.push(`add comment: "${p.comment}"`);q('.operation').textContent=parts.join(' and ');q('.source').textContent=p.source;if(p.state!=='pending'){q('.actions').remove();return n}q('.transition').value=p.transition||'';q('.story-points').value=p.story_points??'';q('.team').value=p.team||'';q('.parent').value=p.parent||'';q('.sprint').value=p.sprint||'';q('.comment').value=p.comment||'';q('.approve').onclick=()=>act(run,p,'approve');q('.reject').onclick=()=>act(run,p,'reject',{reason:'Rejected in approval chat'});q('.edit').onclick=()=>q('.editor').classList.toggle('hidden');q('.save').onclick=()=>act(run,p,'edit',{transition:q('.transition').value||null,story_points:q('.story-points').value===''?null:Number(q('.story-points').value),team:q('.team').value||null,parent:q('.parent').value||null,sprint:q('.sprint').value||null,comment:q('.comment').value||null});return n;}
async function act(run,p,action,body={}){try{await api(`/api/runs/${run.id}/proposals/${p.id}/${action}`,'POST',body);await load()}catch(e){alert(e.message)}}
async function load(){state=await api('/api/state');render()}
$('#analyze').onclick=async()=>{try{await api('/api/runs','POST',{transcript:$('#transcript').value});$('#transcript').value='';await load()}catch(e){alert(e.message)}};load();
