const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
// Safe to commit: this identifies the Jira tenant, not a credential.
const JIRA_BASE_URL = process.env.JIRA_BASE_URL || 'https://nellynguyen.atlassian.net';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const publicDir = path.join(__dirname, 'public');
const db = { runs: [], audit: [], jira: new Map() };

function id() { return crypto.randomUUID(); }
function now() { return new Date().toISOString(); }
function json(res, status, payload) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); }
function read(req) { return new Promise((resolve, reject) => { let body=''; req.on('data', c => body += c); req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('Invalid JSON')); } }); }); }
function audit(type, detail) { db.audit.unshift({ id: id(), at: now(), type, detail }); }

// Local fallback used only when a GenAI credential is unavailable.
function extractUpdatesHeuristic(transcript) {
  const lines = transcript.split(/\n|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
  const byTicket = new Map(), unclear = [];
  for (const rawLine of lines) {
    // Stand-up transcripts commonly prefix each turn with a speaker. Names belong in the
    // meeting record, not in Jira updates, so remove them before extracting content.
    const line = rawLine.replace(/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\s*:\s*/, '');
    const key = line.match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0];
    const lower = line.toLowerCase();
    const status = /\b(done|complete|completed)\b/.test(lower) ? 'Done'
      : /\b(uat|user acceptance)\b/.test(lower) ? 'UAT'
      : /\b(blocked|blocker)\b/.test(lower) ? 'Blocked'
      : /\b(in progress|working on|started)\b/.test(lower) ? 'In Progress' : null;
    // Do not turn narration about the process into Jira noise.
    const isMeta = /\b(i'?ll|will)\s+(add|leave|write)\s+(a\s+)?(comment|note)\b/i.test(line);
    const noteMatch = line.match(/\b(?:put|add|leave|include)\s+(?:a\s+)?(?:note|comment)\s+(?:that\s+)?(.+)/i);
    const blockedOn = line.match(/\bblocked\s+on\s+([A-Z][A-Z0-9]+-\d+)(.*)/i);
    let comment = '';
    if (noteMatch && !isMeta) comment = noteMatch[1].replace(/[.\s]+$/,'').replace(/^it\s+/i,'').trim();
    else if (blockedOn) comment = `Blocked pending ${blockedOn[1]}${blockedOn[2].replace(/\b(first|there)\b|[,;.]+$/gi,'').trim() ? ` ${blockedOn[2].replace(/\b(first|there)\b|[,;.]+$/gi,'').trim()}` : ''}`;

    if (!key && !isMeta && /(done|blocked|uat|in progress|update|ticket)/i.test(line)) unclear.push({ id:id(), text:line, reason:'No Jira ticket key detected' });
    else if (key && !isMeta && (status || comment)) {
      const existing = byTicket.get(key) || { id:id(), ticket:key, status:null, comments:[], story_points:null, team:null, parent:null, sprint:null, sources:[], confidence:'high' };
      if (status) existing.status = status;
      if (comment && !existing.comments.includes(comment)) existing.comments.push(comment);
      existing.sources.push(line);
      byTicket.set(key, existing);
    }
  }
  return { candidates:[...byTicket.values()].map(c => ({ ...c, note:c.comments.join(' ') })), unclear };
}

// Agent 2: candidates -> constrained Jira operations. This is intentionally deterministic:
// the approval layer always sees the exact write payload before execution.
function proposeOperationsHeuristic(candidates) {
  return candidates.map(c => ({
    id:id(), ticket:c.ticket, type:c.status && c.note ? 'transition_and_comment' : c.status ? 'transition' : 'comment',
    transition:c.status, comment:c.note || null, story_points:c.story_points ?? null, team:c.team ?? null, parent:c.parent ?? null, sprint:c.sprint ?? null,
    source:c.sources.join(' '), confidence:c.confidence, state:'pending'
  }));
}

const extractSchema = { type:'object', additionalProperties:false, required:['updates','unclear'], properties:{
  updates:{type:'array',items:{type:'object',additionalProperties:false,required:['ticket','status','durable_note','story_points','team','parent','sprint','confidence'],properties:{ticket:{type:'string'},status:{type:['string','null']},durable_note:{type:['string','null']},story_points:{type:['number','null']},team:{type:['string','null']},parent:{type:['string','null']},sprint:{type:['string','null']},confidence:{type:'string',enum:['high','medium','low']}}}},
  unclear:{type:'array',items:{type:'object',additionalProperties:false,required:['text','reason'],properties:{text:{type:'string'},reason:{type:'string'}}}}
}};
const proposalSchema = { type:'object', additionalProperties:false, required:['proposals','unclear'], properties:{
  proposals:{type:'array',items:{type:'object',additionalProperties:false,required:['ticket','transition','comment','story_points','team','parent','sprint','confidence'],properties:{ticket:{type:'string'},transition:{type:['string','null']},comment:{type:['string','null']},story_points:{type:['number','null']},team:{type:['string','null']},parent:{type:['string','null']},sprint:{type:['string','null']},confidence:{type:'string',enum:['high','medium','low']}}}},
  unclear:{type:'array',items:{type:'object',additionalProperties:false,required:['text','reason'],properties:{text:{type:'string'},reason:{type:'string'}}}}
}};

function outputText(response) {
  if (response.output_text) return response.output_text;
  return (response.output || []).flatMap(item => item.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
}
async function runGenAiAgent(name, instructions, input, schema) {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method:'POST', headers:{'content-type':'application/json',authorization:`Bearer ${process.env.OPENAI_API_KEY}`},
    body:JSON.stringify({model:OPENAI_MODEL,instructions,input,text:{format:{type:'json_schema',name,strict:true,schema}}})
  });
  if (!response.ok) throw new Error(`GenAI request failed (${response.status}): ${await response.text()}`);
  return JSON.parse(outputText(await response.json()));
}
async function extractWithGenAi(transcript) {
  const data = await runGenAiAgent('standup_extraction', 'You are Agent 1, the Scrum Scribe transcript extraction layer. Extract only actionable Jira updates tied to an explicit ticket key. Never include people\'s names, speaker labels, personal attribution, or quotations in any output field. Status is Done, In Progress, Blocked, UAT, or null. Extract story_points, team, parent ticket key, and sprint only when explicitly stated; otherwise use null. Set durable_note to null for ordinary status updates. Use it only for lasting ticket context: blocker dependencies, test or acceptance conditions, risks, or decisions. Ignore promises to update Jira, greetings, acknowledgements, and process chatter. Consolidate mentions of the same ticket. Put unlinked actionable items in unclear.', transcript, extractSchema);
  return { candidates:data.updates.map(u=>({id:id(),ticket:u.ticket,status:u.status,note:u.durable_note,story_points:u.story_points,team:u.team,parent:u.parent,sprint:u.sprint,sources:[],confidence:u.confidence})), unclear:data.unclear.map(x=>({id:id(),...x})) };
}
async function proposeWithGenAi(candidates) {
  const data = await runGenAiAgent('jira_proposals', 'You are Agent 2, the Scrum Scribe Jira operations layer. Convert extracted ticket facts into minimal, safe Jira proposals. Never invent a status, comment, ticket, story points, team, parent, sprint, assignee, description, or personal name. A normal status update must have comment null. Retain a comment only when the durable note is useful ticket context. Put ambiguity in unclear instead of guessing.', JSON.stringify(candidates.map(c=>({ticket:c.ticket,status:c.status,durable_note:c.note,story_points:c.story_points,team:c.team,parent:c.parent,sprint:c.sprint,confidence:c.confidence}))), proposalSchema);
  return { proposals:data.proposals.map(p=>({id:id(),ticket:p.ticket,type:'issue_update',transition:p.transition,comment:p.comment,story_points:p.story_points,team:p.team,parent:p.parent,sprint:p.sprint,source:'Generated from a sanitized stand-up summary.',confidence:p.confidence,state:'pending'})), unclear:data.unclear.map(x=>({id:id(),...x})) };
}
async function orchestrate(transcript) {
  if (!process.env.OPENAI_API_KEY) { const extracted=extractUpdatesHeuristic(transcript); return {proposals:proposeOperationsHeuristic(extracted.candidates),unclear:extracted.unclear,mode:'Rules fallback'}; }
  const extracted=await extractWithGenAi(transcript); const proposed=await proposeWithGenAi(extracted.candidates);
  return {proposals:proposed.proposals,unclear:[...extracted.unclear,...proposed.unclear],mode:`GenAI (${OPENAI_MODEL})`};
}

async function jiraRequest(route, options = {}) {
  const base = JIRA_BASE_URL.replace(/\/$/, '');
  if (!process.env.JIRA_EMAIL || !process.env.JIRA_API_TOKEN) return null;
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64');
  const response = await fetch(`${base}${route}`, { ...options, headers:{ Accept:'application/json', 'Content-Type':'application/json', Authorization:`Basic ${auth}`, ...(options.headers || {}) } });
  if (!response.ok) throw new Error(`Jira ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

function fieldId(fields, names) { return fields.find(f => names.some(n => f.name.toLowerCase() === n.toLowerCase()))?.id; }
function resolveTicket(ticket) { return ticket; }
function editDistance(a, b) {
  const left = String(a).toLowerCase(), right = String(b).toLowerCase();
  const row = Array.from({length:right.length + 1}, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let previous = row[0]; row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[right.length];
}
function closestMatches(target, choices) {
  return [...new Set(choices.filter(Boolean))]
    .map(choice => ({choice, score:editDistance(target, choice)}))
    .sort((a,b) => a.score - b.score || a.choice.localeCompare(b.choice))
    .slice(0,3).map(item => item.choice);
}
function notFoundMessage(kind, requested, choices) {
  const suggestions = closestMatches(requested, choices);
  return `${kind} "${requested}" was not found in Jira.${suggestions.length ? ` Closest match${suggestions.length === 1 ? '' : 'es'}: ${suggestions.join(', ')}.` : ' No available matches were returned by Jira.'}`;
}
async function resolveParentTicket(parent) {
  if (/^[A-Z][A-Z0-9]+-\d+$/i.test(parent)) return resolveTicket(parent);
  const summary = String(parent).trim();
  const jqlValue = summary.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // JQL's text search is more portable across Jira project types than an exact
  // summary comparison. We still require an exact title match before writing.
  const jql = `summary ~ "${jqlValue}"`;
  const result = await jiraRequest(`/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=10`);
  let candidates = result.issues || result.values || [];
  if (!candidates.length) {
    // The picker is a Jira-native fallback for projects whose enhanced-search
    // endpoint does not return a result for a newly created issue.
    const picker = await jiraRequest(`/rest/api/3/issue/picker?query=${encodeURIComponent(summary)}&showSubTasks=true`);
    candidates = (picker.sections || []).flatMap(section => section.issues || []);
  }
  const names = candidates.map(issue => issue.fields?.summary || issue.summary).filter(Boolean);
  const matches = candidates.filter(issue => (issue.fields?.summary || issue.summary || '').trim().toLowerCase() === summary.toLowerCase());
  if (matches.length === 1) return matches[0].key;
  if (!matches.length) throw new Error(notFoundMessage('Parent epic', parent, names));
  throw new Error(`More than one parent matches "${parent}". Use its Jira key instead.`);
}
function projectKey(ticket) { return ticket.split('-')[0]; }
async function resolveTeamValue(ticket, team, field) {
  if (process.env.JIRA_TEAM_VALUE_MAP) {
    const mapped = JSON.parse(process.env.JIRA_TEAM_VALUE_MAP)[team];
    if (mapped) return mapped;
  }
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(team)) return team;
  const jql = `project = ${projectKey(ticket)}`;
  const result = await jiraRequest(`/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${encodeURIComponent(field)}&maxResults=100`);
  const values = (result.issues || result.values || []).map(issue => issue.fields?.[field]).flat().filter(Boolean);
  const match = values.find(value => (value.name || value.title || '').trim().toLowerCase() === String(team).trim().toLowerCase());
  if (match?.id) return match.id;
  throw new Error(notFoundMessage('Team', team, values.map(value => value.name || value.title)));
}
function jiraCommentBody(text) {
  return {
    type:'doc', version:1,
    content:String(text).split(/\r?\n/).filter(Boolean).map(line => ({
      type:'paragraph', content:[{type:'text',text:line}]
    }))
  };
}
async function transitionIssue(ticket, targetStatus) {
  const data = await jiraRequest(`/rest/api/3/issue/${ticket}/transitions`);
  const match = data.transitions.find(t => t.name.toLowerCase() === targetStatus.toLowerCase() || t.to?.name?.toLowerCase() === targetStatus.toLowerCase());
  if (!match) throw new Error(`No Jira transition to "${targetStatus}" is available for ${ticket}.`);
  await jiraRequest(`/rest/api/3/issue/${ticket}/transitions`, {method:'POST',body:JSON.stringify({transition:{id:match.id}})});
}
async function resolveSprintId(ticket, requestedSprint) {
  if (/^\d+$/.test(String(requestedSprint))) return Number(requestedSprint);
  const boardId = process.env.JIRA_BOARD_ID || (await jiraRequest(`/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey(ticket))}`)).values?.[0]?.id;
  if (!boardId) throw new Error(`No Jira board was found for ${projectKey(ticket)}. Set JIRA_BOARD_ID to update sprints.`);
  const result = await jiraRequest(`/rest/agile/1.0/board/${boardId}/sprint?state=active&state=future`);
  const sprint = result.values?.find(s => s.name.toLowerCase() === String(requestedSprint).toLowerCase());
  if (!sprint) throw new Error(notFoundMessage('Sprint', requestedSprint, (result.values || []).map(s => s.name)));
  return sprint.id;
}
async function addIssueToSprint(ticket, requestedSprint) {
  const sprintId = await resolveSprintId(ticket, requestedSprint);
  await jiraRequest(`/rest/agile/1.0/sprint/${sprintId}/issue`, {
    method:'PUT', body:JSON.stringify({issues:[ticket]})
  });
}
async function execute(operation) {
  const simulated = !process.env.JIRA_EMAIL || !process.env.JIRA_API_TOKEN;
  const jiraTicket = resolveTicket(operation.ticket);
  const record = { ticket:operation.ticket, jiraTicket, transition:operation.transition, comment:operation.comment, story_points:operation.story_points, team:operation.team, parent:operation.parent, sprint:operation.sprint, executedAt:now(), simulated, applied:[] };
  if (!simulated) {
    const needsCustomField = operation.story_points != null || operation.team;
    const fields = {};
    if (operation.parent) fields.parent = {key:await resolveParentTicket(operation.parent)};
    if (needsCustomField) {
      const catalog = await jiraRequest('/rest/api/3/field');
      if (operation.story_points != null) { const field = process.env.JIRA_STORY_POINTS_FIELD || fieldId(catalog,['Story points','Story point estimate']); if (!field) throw new Error('Story points field not found. Set JIRA_STORY_POINTS_FIELD.'); fields[field] = operation.story_points; }
      if (operation.team) { const field = process.env.JIRA_TEAM_FIELD || fieldId(catalog,['Team']); if (!field) throw new Error('Team field not found.'); fields[field] = await resolveTeamValue(jiraTicket, operation.team, field); }
    }
    if (Object.keys(fields).length) { await jiraRequest(`/rest/api/3/issue/${jiraTicket}`,{method:'PUT',body:JSON.stringify({fields})}); record.applied.push('fields'); }
    if (operation.sprint) { await addIssueToSprint(jiraTicket,operation.sprint); record.applied.push('sprint'); }
    if (operation.transition) { await transitionIssue(jiraTicket,operation.transition); record.applied.push('status'); }
    if (operation.comment) { await jiraRequest(`/rest/api/3/issue/${jiraTicket}/comment`,{method:'POST',body:JSON.stringify({body:jiraCommentBody(operation.comment)})}); record.applied.push('comment'); }
  }
  db.jira.set(operation.ticket, record); return record;
}

function dashboard() { return { runs:db.runs, audit:db.audit.slice(0,40), jiraConfigured:Boolean(process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN), jiraBaseUrl:JIRA_BASE_URL, genAiConfigured:Boolean(process.env.OPENAI_API_KEY), model:OPENAI_MODEL }; }

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/api/state') return json(res, 200, dashboard());
    if (req.method === 'POST' && req.url === '/api/runs') {
      const { transcript } = await read(req); if (!transcript?.trim()) return json(res,400,{error:'A transcript is required.'});
      const result = await orchestrate(transcript); const run = { id:id(), createdAt:now(), transcript, proposals:result.proposals, unclear:result.unclear, mode:result.mode };
      db.runs.unshift(run); audit('Transcript analyzed', `${run.mode}: ${run.proposals.length} proposal(s), ${run.unclear.length} unclear item(s)`); return json(res,201,run);
    }
    const match = req.url.match(/^\/api\/runs\/([^/]+)\/proposals\/([^/]+)\/(approve|edit|reject)$/);
    if (req.method === 'POST' && match) {
      const [,runId,proposalId,action] = match, body = await read(req); const run = db.runs.find(r=>r.id===runId); const proposal = run?.proposals.find(p=>p.id===proposalId);
      if (!proposal || proposal.state !== 'pending') return json(res,404,{error:'Pending proposal not found.'});
      if (action === 'edit') { for (const field of ['transition','comment','story_points','team','parent','sprint']) if (Object.hasOwn(body,field)) proposal[field] = body[field]; proposal.state='pending'; audit('Proposal revised', proposal.ticket); return json(res,200,proposal); }
      if (action === 'reject') { proposal.state='rejected'; proposal.reason=body.reason || 'Rejected by user'; audit('Proposal rejected', proposal.ticket); return json(res,200,proposal); }
      proposal.state='executing';
      try {
        const result = await execute(proposal); proposal.state='executed'; proposal.result=result; audit(result.simulated ? 'Simulated Jira update' : 'Jira update executed', proposal.ticket); return json(res,200,proposal);
      } catch (error) {
        proposal.state='pending'; proposal.error=error.message;
        throw error;
      }
    }
    const file = req.url === '/' ? 'index.html' : req.url.replace(/^\//,''); const target = path.resolve(publicDir,file);
    if (!target.startsWith(publicDir) || !fs.existsSync(target)) return json(res,404,{error:'Not found'});
    res.writeHead(200, {'content-type': target.endsWith('.js')?'application/javascript':target.endsWith('.css')?'text/css':'text/html'}); fs.createReadStream(target).pipe(res);
  } catch (error) { json(res,500,{error:error.message}); }
});
server.listen(PORT, () => console.log(`Scrum Scribe running at http://localhost:${PORT}`));
