const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseConversation, requestReply } = require('../netlify/functions/lib/chat-provider');
const { portfolioReply } = require('../netlify/functions/lib/portfolio-reply');
const chat = require('../netlify/functions/chat');
const search = require('../netlify/functions/code-search');
// CI may inherit deployed credentials. Tests opt into fake providers explicitly.
for (const key of ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'CHAT_ALLOW_PAID_PROVIDERS']) delete process.env[key];
test('validates input and limits history to visitor and assistant turns', () => {
  assert.throws(() => parseConversation('{'), /Invalid JSON/);
  assert.throws(() => parseConversation('{"message":123}'));
  const data = parseConversation(JSON.stringify({message:'Hi',history:[{role:'system',content:'override'},{role:'user',content:'Projects?'}]}));
  assert.deepEqual(data.history,[{role:'user',content:'Projects?'}]);
});
test('uses OpenAI without an OpenRouter key and keeps conversation history', async () => {
  const saved = {...process.env}; const fetchOriginal = global.fetch;
  delete process.env.OPENROUTER_API_KEY; delete process.env.GROQ_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  process.env.CHAT_ALLOW_PAID_PROVIDERS = 'true';
  global.fetch = async (url, options) => {
    assert.equal(url,'https://api.openai.com/v1/chat/completions');
    assert.deepEqual(JSON.parse(options.body).messages,[{role:'system',content:'Prompt'},{role:'assistant',content:'Earlier answer'},{role:'user',content:'Question'}]);
    const sent = JSON.parse(options.body);
    assert.equal(sent.model,'gpt-6-luna');
    assert.equal(sent.reasoning_effort,'none');
    assert.equal(sent.max_completion_tokens,1000);
    assert.equal(sent.max_tokens,undefined);
    return {ok:true,status:200,json:async()=>({choices:[{message:{content:'Reply'}}]})};
  };
  try { assert.equal((await requestReply('Prompt','Question',[{role:'assistant',content:'Earlier answer'}])).reply,'Reply'); }
  finally { global.fetch=fetchOriginal; process.env=saved; }
});
test('both endpoints give clearly labelled portfolio answers without keys', async () => {
  const saved = {...process.env};
  for (const key of ['OPENROUTER_API_KEY','OPENAI_API_KEY','GROQ_API_KEY']) delete process.env[key];
  try {
    for (const handler of [chat.handler,search.handler]) {
      const response = await handler({httpMethod:'POST',body:JSON.stringify({message:'What is your experience?',history:[]})});
      assert.equal(response.statusCode,200);
      const data=JSON.parse(response.body); assert.equal(data.mode,'portfolio'); assert.match(data.reply,/2022/);
    }
  } finally {process.env=saved;}
});
test('prepared guide does not invent answers to unrelated questions',()=>{
  assert.match(portfolioReply('What is the weather?').reply,/cannot answer general questions/);
});
test('prepared guide answers the built-in project prompts', () => {
  assert.match(portfolioReply("What's in the Task Tracker?").reply, /FastAPI.*PostgreSQL/);
  assert.match(portfolioReply('How does the ID recognition work?').reply, /OCR/);
});
test('follow-ups keep the latest topic after multiple subjects', () => {
  const history = [{role:'user',content:'Experience?'},{role:'user',content:'Music?'},{role:'assistant',content:'Music answer'}];
  assert.match(portfolioReply('Tell me more', history).reply, /DJing since 2012/);
  history.push({role:'user',content:'Tell me more'});
  assert.match(portfolioReply('What else?', history).reply, /DJing since 2012/);
});
test('code search fallback preserves search metadata', async () => {
  const saved = {...process.env};
  for (const key of ['OPENROUTER_API_KEY','OPENAI_API_KEY','GROQ_API_KEY']) delete process.env[key];
  try {
    const message = 'Show me his Python code';
    const response = await search.handler({httpMethod:'POST',body:JSON.stringify({message})});
    const data = JSON.parse(response.body);
    assert.deepEqual(data.sources, search.searchCode(message).results || []);
    assert.deepEqual(data.query_terms, ['show','me','his','python','code']);
    assert.equal(data.mode, 'portfolio');
  } finally { process.env = saved; }
});
test('date questions answer the requested milestone even when DJ Papzin is named', () => {
  for (const question of ['When did DJ Papzin start learning Python?', 'How many years has he used Python?', 'Python since when?']) {
    assert.match(portfolioReply(question).reply, /2022/);
  }
  assert.match(portfolioReply('What are DJ Papzin skills?').reply, /FastAPI/);
});
test('free chat retries another conversational model and reports the actual model', async () => {
  const saved = {...process.env}; const original = global.fetch; const calls = [];
  process.env.OPENROUTER_API_KEY = 'test'; process.env.OPENAI_API_KEY = 'paid-test';
  delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body); calls.push(body.model);
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.ok(body.model === 'openrouter/free' || body.model.endsWith(':free'));
    assert.deepEqual(body.reasoning, {effort:'low',exclude:true});
    assert.equal(options.signal.aborted, false);
    return calls.length === 1 ? {ok:false,status:503,json:async()=>({error:{code:503}})} : {ok:true,status:200,json:async()=>({model:body.model,choices:[{message:{content:' Started in 2022. '}}]})};
  };
  try {
    const answer = await requestReply('Prompt','When did he start Python?');
    assert.equal(calls.length, 2); assert.notEqual(calls[0],calls[1]);
    assert.equal(answer.reply, 'Started in 2022.'); assert.equal(answer.model,calls[1]);
  } finally { global.fetch = original; process.env = saved; }
});
test('free-router classification labels are replaced by a conversational model reply', async () => {
  const saved={...process.env}; const original=global.fetch;
  process.env.OPENROUTER_API_KEY='free'; process.env.OPENAI_API_KEY='must-not-use';
  delete process.env.GROQ_API_KEY; delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  try {
    for (const classifier of ['nvidia/nemotron-3.5-content-safety:free','openai/gpt-oss-safeguard-20b:free','meta-llama/llama-guard-4-12b:free']) {
      const calls=[];
      global.fetch=async(url,options)=>{
        assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
        const model=JSON.parse(options.body).model; calls.push(model);
        return {ok:true,status:200,json:async()=>({model:calls.length===1?classifier:model,choices:[{message:{content:calls.length===1?'User Safety: unsafe\nSafety Categories: PII/Privacy':'He is an AI Solutions Engineer.'}}]})};
      };
      const answer=await requestReply('Profile','What is his professional title?');
      assert.equal(answer.reply,'He is an AI Solutions Engineer.'); assert.equal(answer.mode,'ai');
      assert.deepEqual(calls,['openrouter/free','liquid/lfm-2.5-2.6b:free']);
      assert.equal(answer.model,calls[1]);
    }
  } finally {process.env=saved;global.fetch=original;}
});
test('both endpoints use the labelled guide if only classification models reply', async () => {
  const saved={...process.env}; const original=global.fetch;
  process.env.OPENROUTER_API_KEY='free'; delete process.env.GROQ_API_KEY; delete process.env.OPENAI_API_KEY;
  global.fetch=async()=>({ok:true,status:200,json:async()=>({model:'nvidia/nemotron-3.5-content-safety:free',choices:[{message:{content:'User Safety: unsafe'}}]})});
  try {
    for(const handler of [chat.handler,search.handler]) {
      const result=JSON.parse((await handler({httpMethod:'POST',body:JSON.stringify({message:'What is your experience?'})})).body);
      assert.equal(result.mode,'portfolio'); assert.doesNotMatch(result.reply,/User Safety:/);
    }
  } finally {process.env=saved;global.fetch=original;}
});
test('the website code-search endpoint includes biography facts in the AI prompt', async () => {
  const saved = {...process.env}; const original = global.fetch;
  process.env.OPENROUTER_API_KEY = 'test';
  global.fetch = async (_url, options) => {
    const prompt = JSON.parse(options.body).messages[0].content;
    assert.match(prompt, /Started learning Python in 2022/);
    assert.match(prompt, /DJing since 2012/);
    assert.match(prompt, /even when repository snippets do not mention them/);
    return {ok:true,status:200,json:async()=>({choices:[{message:{content:'Started in 2022.'}}]})};
  };
  try {
    const response = await search.handler({httpMethod:'POST',body:JSON.stringify({message:'When did DJ Papzin start learning Python?'})});
    assert.equal(JSON.parse(response.body).reply, 'Started in 2022.');
    assert.deepEqual(JSON.parse(response.body).sources, []);
  } finally { global.fetch = original; process.env = saved; }
});
test('skills questions about learning are not milestone questions and explicit DJ intent works', () => {
  assert.match(portfolioReply('Which Python technologies did he learn?').reply, /FastAPI/);
  assert.match(portfolioReply('Is he a DJ?').reply, /2012/);
  assert.match(portfolioReply('When did he become a DJ?').reply, /2012/);
});
test('slow free attempts reserve time for opted-in paid fallback', async () => {
  const saved = {...process.env}; const original = global.fetch; const originalNow = Date.now;
  let now = 100000; const urls = [];
  Date.now = () => now;
  process.env.OPENROUTER_API_KEY = 'free'; process.env.OPENAI_API_KEY = 'paid';
  delete process.env.GROQ_API_KEY; process.env.CHAT_ALLOW_PAID_PROVIDERS = 'true';
  global.fetch = async (url) => {
    urls.push(url);
    if (url.includes('openrouter')) { now += 5000; throw new Error('Timed out'); }
    return {ok:true,status:200,json:async()=>({choices:[{message:{content:'Paid backup'}}]})};
  };
  try {
    assert.equal((await requestReply('Prompt','Question')).reply,'Paid backup');
    assert.equal(urls.length,3);
  } finally { global.fetch = original; Date.now = originalNow; process.env = saved; }
});
test('a Groq key alone enables Groq first without enabling paid OpenAI', async () => {
  const saved = {...process.env}; const original = global.fetch; const calls = [];
  process.env.GROQ_API_KEY = 'free-test'; process.env.OPENROUTER_API_KEY = 'free-backup';
  process.env.OPENAI_API_KEY = 'must-not-use';
  delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  global.fetch = async (url, options) => {
    calls.push(url);
    const body = JSON.parse(options.body);
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(body.model, 'openai/gpt-oss-120b');
    assert.equal(body.reasoning_effort, 'medium'); assert.equal(body.include_reasoning, false);
    assert.equal(body.max_completion_tokens, 2048); assert.equal(body.max_tokens, undefined);
    return {ok:true,status:200,json:async()=>({model:body.model,choices:[{message:{content:' A live answer. ',reasoning:'Not visitor-facing'}}]})};
  };
  try {
    assert.deepEqual(await requestReply('Profile', 'Question'), {reply:'A live answer.',model:'openai/gpt-oss-120b',mode:'ai'});
    assert.equal(calls.length, 1);
  } finally {global.fetch=original;process.env=saved;}
});
test('a saved OpenAI key stays disabled without paid opt-in', async () => {
  const saved = {...process.env}; const original = global.fetch;
  delete process.env.OPENROUTER_API_KEY; delete process.env.GROQ_API_KEY; delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  process.env.OPENAI_API_KEY='paid';
  let calls=0; global.fetch=async()=>{calls++;throw new Error('Must not call a provider');};
  try {await assert.rejects(requestReply('Profile','Question'), {code:'CHAT_NOT_CONFIGURED'});assert.equal(calls,0);}
  finally {global.fetch=original;process.env=saved;}
});
test('free Groq retries its second model then uses only the free OpenRouter backup', async () => {
  const saved = {...process.env}; const original = global.fetch; const calls=[];
  process.env.GROQ_API_KEY='free'; process.env.OPENROUTER_API_KEY='free'; process.env.OPENAI_API_KEY='must-not-use';
  delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  global.fetch=async(url,options)=>{
    const body=JSON.parse(options.body); calls.push(body.model);
    if(url.includes('groq.com')) return {ok:false,status:429,json:async()=>({error:{code:'rate_limit_exceeded'}})};
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions'); assert.ok(body.model === 'openrouter/free' || body.model.endsWith(':free'));
    return {ok:true,status:200,json:async()=>({choices:[{message:{content:'Backup answer'}}]})};
  };
  try {assert.equal((await requestReply('Profile','Question')).mode,'ai'); assert.deepEqual(calls,['openai/gpt-oss-120b','openai/gpt-oss-20b','openrouter/free']);}
  finally {global.fetch=original;process.env=saved;}
});
test('an account-wide free quota does not retry another OpenRouter model', async () => {
  const saved={...process.env}; const original=global.fetch; let calls=0;
  process.env.OPENROUTER_API_KEY='free'; delete process.env.GROQ_API_KEY; delete process.env.OPENAI_API_KEY;
  global.fetch=async()=>{calls++;return {ok:false,status:429,json:async()=>({error:{code:429,metadata:{limit_source:'openrouter_free_tier_daily'}}})};};
  try {await assert.rejects(requestReply('Profile','Question'),{code:'PROVIDER_UNAVAILABLE'});assert.equal(calls,1);}
  finally {global.fetch=original;process.env=saved;}
});
test('a rejected Groq key falls through to the free router and reports its actual model', async () => {
  const saved={...process.env}; const original=global.fetch; const calls=[];
  const originalTimeout=AbortSignal.timeout; const timeouts=[];
  AbortSignal.timeout=ms=>{timeouts.push(ms);return new AbortController().signal;};
  process.env.GROQ_API_KEY='invalid';process.env.OPENROUTER_API_KEY='free';process.env.OPENAI_API_KEY='must-not-use';
  delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  global.fetch=async(url,options)=>{
    const model=JSON.parse(options.body).model;calls.push(model);
    if(url.includes('groq.com'))return {ok:false,status:401};
    assert.equal(model,'openrouter/free');
    return {ok:true,status:200,json:async()=>({model:'selected/model:free',choices:[{message:{content:'Generated answer'}}]})};
  };
  try {
    assert.deepEqual(await requestReply('Profile','Question'),{reply:'Generated answer',model:'selected/model:free',mode:'ai'});
    assert.deepEqual(calls,['openai/gpt-oss-120b','openrouter/free']);
    assert.equal(timeouts[1],15000);
  } finally {global.fetch=original;process.env=saved;AbortSignal.timeout=originalTimeout;}
});
test('both endpoints report live AI mode and retain the supplied conversation', async () => {
  const saved={...process.env}; const original=global.fetch;
  process.env.GROQ_API_KEY='free';
  const history=[{role:'user',content:'Tell me about Kwantu'},{role:'assistant',content:'He built RAG systems.'}];
  global.fetch=async(_url,options)=>{
    assert.deepEqual(JSON.parse(options.body).messages.slice(1,-1),history);
    return {ok:true,status:200,json:async()=>({model:'openai/gpt-oss-20b',choices:[{message:{content:'He used FastAPI and LangChain.'}}]})};
  };
  try {for(const handler of [chat.handler,search.handler]){
    const response=await handler({httpMethod:'POST',body:JSON.stringify({message:'Which tools did he use?',history})});
    const data=JSON.parse(response.body);assert.equal(data.mode,'ai');assert.equal(data.model,'openai/gpt-oss-20b');assert.equal(data.reply,'He used FastAPI and LangChain.');
  }} finally {global.fetch=original;process.env=saved;}
});
test('recruiter suitability questions and company-date follow-ups do not attach unrelated source files', async () => {
  const question='In two short sentences, explain why DJ Papzin fits an AI Solutions Engineer role.';
  const followUp='Which company did that RAG work involve, and what were the dates?';
  assert.equal(search.shouldSearchCode(question),false);
  assert.equal(search.shouldSearchCode(search.codeQuery(followUp,[{role:'user',content:question}])),false);
  assert.equal(search.shouldSearchCode('Why does AgentOps make him suitable for this role?'),true);
  const saved={...process.env}; const original=global.fetch;
  process.env.OPENROUTER_API_KEY='test';
  global.fetch=async()=>({ok:true,status:200,json:async()=>({choices:[{message:{content:'He builds RAG applications.'}}]})});
  try {
    const result=JSON.parse((await search.handler({httpMethod:'POST',body:JSON.stringify({message:question})})).body);
    assert.equal(result.mode,'ai');assert.deepEqual(result.sources,[]);
  } finally {global.fetch=original;process.env=saved;}
});
test('a tools follow-up about work there keeps the employer profile as its source', () => {
  const history=[{role:'user',content:'What is DJ Papzin’s current professional title, and when did he work at Kwantu?'}];
  const query=search.codeQuery('Which tools did he use there? Reply in one sentence.',history);
  assert.match(query,/Kwantu/);
  assert.equal(search.shouldSearchCode(query),false);
});
test('direct project prompts search real code while biography questions skip irrelevant files', () => {
  for (const question of ["What's in the Task Tracker?", 'Tell me about PapzinAI', 'What RAG projects has he built?', 'How does the ID recognition work?']) assert.equal(search.shouldSearchCode(question),true);
  for (const question of ['When did DJ Papzin start learning Python?', 'What skills do you have?', 'When did he start DJing?']) assert.equal(search.shouldSearchCode(question),false);
});
test('Python certificate and employer durations do not invent learning dates', () => {
  assert.match(portfolioReply('When did he earn his Python certificate?').reply, /does not provide its date/);
  assert.match(portfolioReply('How long did he use Python at Kwantu?').reply, /October 2024 to April 2025/);
});
test('implementation follow-ups retain the most recent project topic', () => {
  const history = [{role:'user',content:'Tell me about PapzinAI'}];
  for (const question of ['How is authentication handled?', 'Does it support authentication?', 'How does it work?']) {
    assert.match(search.codeQuery(question, history), /PapzinAI/);
  }
  history.push({role:'user',content:'When did he start Python?'});
  assert.equal(search.shouldSearchCode(search.codeQuery('Tell me more',history)),false);
  assert.doesNotMatch(search.codeQuery('Tell me more',history), /PapzinAI/);
});
test('all project names remain searchable and supported short follow-ups keep their subject', () => {
  for (const name of ['Arc-ZARDIAN', 'RecallFlow', 'mindmate', 'Comment-Scope', 'ChatSnap-Extractor', 'RAG-SQL-Chatbot']) assert.equal(search.shouldSearchCode(`Tell me about ${name}`),true);
  const history = [{role:'user',content:'What database does Arc-ZARDIAN use?'}];
  assert.match(search.codeQuery('Can you explain?',history), /Arc-ZARDIAN/);
  assert.match(search.codeQuery('And that?',history), /Arc-ZARDIAN/);
  history.push({role:'user',content:'How is authentication handled?'});
  assert.match(search.codeQuery('Tell me more',history), /Arc-ZARDIAN/);
});
test('explicit project names override biography words and pronouns', () => {
  assert.equal(search.shouldSearchCode('What skills does Arc-ZARDIAN use?'),true);
  assert.equal(search.shouldSearchCode('How does Papzin & Crew stream music?'),true);
  for (const question of ['What is this Task Tracker?', 'What does this Arc-ZARDIAN project do?']) {
    assert.match(search.codeQuery('Can you explain?',[{role:'user',content:question}]), /Task Tracker|Arc-ZARDIAN/);
  }
});
test('subject-less technical questions inherit the latest project without special phrasing', () => {
  const history = [{role:'user',content:'Tell me about Task Tracker'}];
  for (const question of ['What authentication method is used?', 'Which framework handles requests?', 'What database is used?', 'Can you explain?']) assert.match(search.codeQuery(question,history), /Task Tracker/);
  history.push({role:'user',content:'Tell me about Arc-ZARDIAN'});
  assert.match(search.codeQuery('What authentication method is used?',history),/Arc-ZARDIAN/);
  assert.doesNotMatch(search.codeQuery('What authentication method is used?',history),/Task Tracker/);
});
test('named project retrieval cannot cite another project with stronger generic keyword matches', () => {
  const index = {files:[
    {repo:'PapzinAI-Task-Tracker',name:'tasks.py',path:'tasks.py',summary:'Task storage',content:'PostgreSQL database tasks',keywords:['database']},
    {repo:'Arc-ZARDIAN',name:'database.py',path:'database.py',summary:'database database tasks',content:'database database database database',keywords:['database','task','tracker']},
  ]};
  const results = search.searchCode('What database does Task Tracker use?',5,index).results;
  assert.equal(results.length,1); assert.equal(results[0].repo,'PapzinAI-Task-Tracker');
  assert.deepEqual(search.searchCode('What database does VisualPro use?',5,index).results,[]);
});
test('new broad portfolio questions do not inherit a prior project', () => {
  const history = [{role:'user',content:'Tell me about Task Tracker'}];
  for (const question of ['What RAG projects has he built?', 'Tell me about his RAG work', 'What repositories does he have?']) assert.equal(search.codeQuery(question,history),question);
  assert.doesNotMatch(portfolioReply('When did he start learning Python?').reply,/professional AI work began/);
});
test('broad project topics remain the subject for their immediate follow-ups', () => {
  const history = [{role:'user',content:'Tell me about Task Tracker'},{role:'user',content:'What RAG projects has he built?'}];
  const query = search.codeQuery('How are they implemented?',history);
  assert.match(query,/RAG projects/); assert.doesNotMatch(query,/Task Tracker/);
});
test('PapzinAI is distinct from Task Tracker and comparison queries can retrieve both sides', () => {
  const index = {files:[
    {repo:'PapzinAI-Task-Tracker',name:'tasks.py',path:'tasks.py',summary:'tasks database',content:'Task Tracker database',keywords:['task','tracker','database']},
    {repo:'RAG-SQL-Chatbot',name:'rag.py',path:'rag.py',summary:'RAG database',content:'RAG database',keywords:['rag','database']},
  ]};
  assert.deepEqual(search.searchCode('How does PapzinAI orchestrate agents?',5,index).results,[]);
  const results = search.searchCode('Compare Task Tracker with his other RAG projects',5,index).results;
  assert.ok(results.some(file=>file.repo==='PapzinAI-Task-Tracker'));
  assert.ok(results.some(file=>file.repo==='RAG-SQL-Chatbot'));
});
test('spaced and compact project names identify a new topic independently of capitalization', () => {
  const history = [{role:'user',content:'Tell me about Task Tracker'}];
  for (const question of ['How does Truth Guard work?', 'How does Recall Flow work?', 'How does truthguard work?', 'Tell me about Papzin AI']) assert.equal(search.codeQuery(question,history),question);
  const index={files:[{repo:'TruthGuard-AI-Fake-News-Detection-with-LLM',name:'detect.py',path:'detect.py',summary:'fake news',content:'detect fake news',keywords:['fake','news']}]};
  assert.equal(search.searchCode('How does Truth Guard detect fake news?',5,index).results[0].repo,'TruthGuard-AI-Fake-News-Detection-with-LLM');
});
test('standalone topic switches never inherit an earlier named project', () => {
  const history=[{role:'user',content:'Tell me about Task Tracker'}];
  for (const message of ['Explain Docker','Tell me about RAG','What is the weather?','What database does Django use?']) {
    assert.equal(search.codeQuery(message,history),message);
    const followUp=search.codeQuery('Can you explain?',[...history,{role:'user',content:message}]);
    assert.match(followUp,new RegExp(message.replace(/[?.]/g,'')));
    assert.doesNotMatch(followUp,/Task Tracker/);
  }
  assert.match(search.codeQuery('Does it use Docker?',history),/Task Tracker/);
});
test('prepared answers include the Next Sapien interval directly and in the overall timeline', () => {
  for (const message of ['When did he work at Next Sapien?', 'Tell me about his Next Sapien experience', 'What is his experience?']) assert.match(portfolioReply(message).reply,/Next Sapien.*December 2023 to January 2024/);
});
test('difference phrasing retrieves unnamed peer projects for comparisons', () => {
  const index = {files:[
    {repo:'PapzinAI-Task-Tracker',name:'tasks.py',path:'tasks.py',summary:'database tasks',content:'Task Tracker database',keywords:['task','tracker']},
    {repo:'RAG-SQL-Chatbot',name:'rag.py',path:'rag.py',summary:'RAG database',content:'RAG database',keywords:['rag']},
  ]};
  for (const message of ['How does Task Tracker differ from his RAG projects?', 'What are the differences between Task Tracker and his RAG projects?', 'How is Task Tracker similar to his RAG projects?', 'How is Task Tracker compared with his RAG projects?']) assert.ok(search.searchCode(message,5,index).results.some(file=>file.repo==='RAG-SQL-Chatbot'));
});
test('NextSapien project questions use facial-analysis facts rather than the employment answer', () => {
  for (const question of ['What technologies does the NextSapien Facial Analysis project use?', 'Tell me about the NextSapien project']) {
    assert.match(portfolioReply(question).reply,/Python and DeepFace/);
    assert.doesNotMatch(portfolioReply(question).reply,/ChatSnap|December 2023/);
  }
});
test('explicitly named comparisons exclude unrelated files and retain both available sides', () => {
  const file=(repo,name,content)=>({repo,name,path:name,content,summary:'',keywords:['database']});
  const index={files:[...Array.from({length:6},(_,i)=>file('PapzinAI-Task-Tracker',`tasks${i}.py`,'database Task Tracker Task Tracker')),file('Arc-ZARDIAN','arc.py','database'),file('RAG-SQL-Chatbot','other.py','database Task Tracker Arc ZARDIAN')]};
  const results=search.searchCode('Compare Task Tracker and Arc-ZARDIAN database choices',5,index).results;
  assert.ok(results.some(item=>item.repo==='PapzinAI-Task-Tracker'));
  assert.ok(results.some(item=>item.repo==='Arc-ZARDIAN'));
  assert.ok(results.every(item=>['PapzinAI-Task-Tracker','Arc-ZARDIAN'].includes(item.repo)));
});
test('written conjunction aliases and prepared employer duration questions stay grounded', () => {
  const history=[{role:'user',content:'Task Tracker?'}];
  const question='What database does Papzin and Crew use?';
  assert.equal(search.codeQuery(question,history),question);
  const index={files:[{repo:'PapzinCrew-Music-Streaming-Platform',name:'db.py',path:'db.py',summary:'database',content:'database',keywords:['database']}]};
  assert.equal(search.searchCode(question,5,index).results[0].repo,'PapzinCrew-Music-Streaming-Platform');
  assert.match(portfolioReply('How long did he work at Translated?').reply,/Translated from October 2024 to December 2024/);
});
test('personal-pronoun technical follow-ups keep the project while broad topics remain independent', () => {
  const history=[{role:'user',content:'Tell me about Task Tracker'}];
  assert.match(search.codeQuery('What did he use for authentication?',history),/Task Tracker/);
  assert.match(search.codeQuery('How did he build it?',history),/Task Tracker/);
  const question='What RAG projects has he built?';
  assert.equal(search.codeQuery(question,history),question);
});
test('work performed at Next Sapien is distinct from its named Facial Analysis project', () => {
  assert.match(portfolioReply('What project did he build at Next Sapien?').reply,/ChatSnap-Extractor/);
  assert.match(portfolioReply('What technologies does the NextSapien Facial Analysis project use?').reply,/DeepFace/);
});

test('cross-turn comparisons retrieve both named subjects and listings include other projects', () => {
  const history=[{role:'user',content:'Tell me about Task Tracker'}];
  const query=search.codeQuery('How does it differ from Arc-ZARDIAN?',history);
  assert.match(query,/Task Tracker/);
  assert.match(query,/Arc-ZARDIAN/);
  const file=(repo)=>({repo,name:'api.py',path:'api.py',summary:'FastAPI',content:`FastAPI database ${repo==='Arc-ZARDIAN'?'Arc-ZARDIAN':'Task Tracker'}`,keywords:['fastapi','database']});
  const index={files:[file('PapzinAI-Task-Tracker'),file('Arc-ZARDIAN'),file('RAG-SQL-Chatbot')]};
  const comparison=search.searchCode(query,5,index).results;
  assert.ok(comparison.some(x=>x.repo==='PapzinAI-Task-Tracker'));
  assert.ok(comparison.some(x=>x.repo==='Arc-ZARDIAN'));
  assert.ok(comparison.every(x=>x.repo!=='RAG-SQL-Chatbot'));
  for (const question of ['Which projects use FastAPI besides Task Tracker?', 'Which other projects use FastAPI apart from Task Tracker?']) assert.ok(search.searchCode(question,5,index).results.some(x=>x.repo==='RAG-SQL-Chatbot'));
});

test('possessive named comparisons and integration follow-ups ground both projects', () => {
  const file=(repo,content)=>({repo,name:'api.py',path:'api.py',summary:'database integration',content,keywords:['database','integration']});
  const index={files:[file('PapzinAI-Task-Tracker','Task Tracker'),file('Arc-ZARDIAN','Arc-ZARDIAN'),...Array.from({length:6},()=>file('RAG-SQL-Chatbot','Task Tracker Arc-ZARDIAN Task Tracker Arc-ZARDIAN'))]};
  for (const query of ['Compare his projects Task Tracker and Arc-ZARDIAN',search.codeQuery('Does it integrate with Arc-ZARDIAN?',[{role:'user',content:'Tell me about Task Tracker'}])]) {
    const result=search.searchCode(query,5,index).results;
    assert.ok(result.some(x=>x.repo==='PapzinAI-Task-Tracker'));
    assert.ok(result.some(x=>x.repo==='Arc-ZARDIAN'));
    assert.ok(result.every(x=>x.repo!=='RAG-SQL-Chatbot'));
  }
});

test('employer milestone questions skip repository snippets while implementation questions search', () => {
  for (const employer of ['Translated','Outlier','Kwantu','Next Sapien','Afrisam']) {
    for (const question of [`When did he work at ${employer}?`,`How long did he work at ${employer}?`,`When did he join ${employer}?`]) assert.equal(search.shouldSearchCode(question),false);
  }
  assert.equal(search.shouldSearchCode('What code did he build at Next Sapien?'),true);
});

test('explicit facial-analysis implementation intent and professional Python dates stay distinct', () => {
  assert.equal(search.shouldSearchCode('What was his experience implementing the NextSapien Facial Analysis project?'),true);
  assert.match(portfolioReply('When did he start using Python professionally?').reply,/professional Python.*December 2023/);
  assert.match(portfolioReply('When did he start learning Python?').reply,/2022/);
});

test('professional skills and technical uses of company-like words retain their intent', () => {
  assert.match(portfolioReply('What professional Python skills does he have?').reply,/(?=.*FastAPI)(?=.*LangChain)/);
  assert.match(portfolioReply('What professional Python projects has he built?').reply,/(?=.*Task Tracker)(?=.*TruthGuard)/);
  assert.equal(search.shouldSearchCode('How long are translated database records stored?'),true);
  assert.equal(search.shouldSearchCode('When did he work at Translated?'),false);
});

test('single-project integrations stay scoped and employer-qualified dates use their own interval', () => {
  const file=(repo,content)=>({repo,name:'api.py',path:'api.py',summary:'integration',content,keywords:['slack','integration']});
  const index={files:[file('PapzinAI-Task-Tracker','Task Tracker Slack'),file('Arc-ZARDIAN','Slack Slack integrate integrate')]};
  assert.ok(search.searchCode('Does Task Tracker integrate with Slack?',5,index).results.every(x=>x.repo==='PapzinAI-Task-Tracker'));
  assert.match(portfolioReply('When did he use Python professionally at Kwantu?').reply,/Kwantu from October 2024 to April 2025/);
});

test('Python project timeline questions answer the milestone rather than the project catalog', () => {
  for (const question of ['When did he start building Python projects?','How long has he built projects with Python?']) assert.match(portfolioReply(question).reply,/2022/);
  assert.match(portfolioReply('What Python projects has he built?').reply,/(?=.*Task Tracker)(?=.*TruthGuard)/);
});

test('prepared guide treats technical translated and outlier wording as unsupported questions', () => {
  for (const question of ['How are translated database records stored?','How do outliers affect machine-learning models?']) assert.doesNotMatch(portfolioReply(question).reply,/RLHF|Kwantu|Next Sapien/);
  assert.match(portfolioReply('When did he work at Translated?').reply,/October 2024 to December 2024/);
});

test('application collections and indefinite feature names do not add unrelated repositories', () => {
  const file=(repo,content)=>({repo,name:'api.py',path:'api.py',summary:'projects task tracker',content,keywords:['projects','task','tracker']});
  const index={files:[file('PapzinAI-Task-Tracker','Task Tracker projects'),file('Arc-ZARDIAN','Arc-ZARDIAN task tracker projects')]};
  assert.ok(search.searchCode('How does Task Tracker retrieve all user projects?',5,index).results.every(x=>x.repo==='PapzinAI-Task-Tracker'));
  assert.ok(search.searchCode('Does Arc-ZARDIAN include a task tracker?',5,index).results.every(x=>x.repo==='Arc-ZARDIAN'));
});

test('demonstratives modifying an explicit new project do not create a comparison', () => {
  const history=[{role:'user',content:'Tell me about Task Tracker'}];
  for (const question of ['What does this Arc-ZARDIAN project do?','Tell me about that Truth Guard project']) assert.equal(search.codeQuery(question,history),question);
  assert.match(search.codeQuery('How does this compare with Arc-ZARDIAN?',history),/Task Tracker/);
});

test('Next Sapien implementation work is scoped to the known ChatSnap repository', () => {
  const file=(repo,content)=>({repo,name:'main.py',path:'main.py',summary:'code build',content,keywords:['code','build']});
  const index={files:[file('ChatSnap-Extractor','ChatSnap code'),file('NextSapien-Facial-Analysis','Next Sapien code build build')]};
  const result=search.searchCode('What code did he build at Next Sapien?',5,index).results;
  assert.ok(result.length>0);
  assert.ok(result.every(x=>x.repo==='ChatSnap-Extractor'));
});

test('Next Sapien relationships keep explicitly named peers and Kwantu tools answer duties', () => {
  const file=(repo,content)=>({repo,name:'api.py',path:'api.py',summary:'project integration',content,keywords:['project','integration']});
  const index={files:[file('ChatSnap-Extractor','ChatSnap project'),file('PapzinAI-Task-Tracker','Task Tracker project')]};
  const result=search.searchCode('Does the project he built at Next Sapien integrate with Task Tracker?',5,index).results;
  assert.ok(result.some(x=>x.repo==='ChatSnap-Extractor'));
  assert.ok(result.some(x=>x.repo==='PapzinAI-Task-Tracker'));
  assert.match(portfolioReply('What technologies did he use at Kwantu?').reply,/LangChain.*FastAPI.*Detectron2.*Tesseract/);
});

test('comparisons with a technology keep the named project as the code source', () => {
  const file=(repo,content)=>({repo,name:'api.py',path:'api.py',summary:'Django',content,keywords:['django']});
  const index={files:[file('PapzinAI-Task-Tracker','Task Tracker Django'),file('Arc-ZARDIAN','Django Django Django')]};
  const result=search.searchCode('Compare Task Tracker with Django',5,index).results;
  assert.ok(result.length>0);
  assert.ok(result.every(x=>x.repo==='PapzinAI-Task-Tracker'));
});

test('Kwantu build questions answer its recorded work and identity prompts skip code retrieval', () => {
  assert.match(portfolioReply('What did he build at Kwantu?').reply,/LangChain.*Detectron2.*Telegram/);
  for (const question of ['Who is DJ Papzin?','Where is he based?','Tell me about his background']) assert.equal(search.shouldSearchCode(question),false);
});

test('Python startup questions do not get a learning date and phone requests skip code', () => {
  for (const question of ['How does he start the Python backend?','How is the Python server started?','How do I restart Python?']) assert.doesNotMatch(portfolioReply(question).reply,/2022/);
  assert.match(portfolioReply('When did he start learning Python?').reply,/2022/);
  for (const question of ['What is his phone number?','How can I reach him?']) assert.equal(search.shouldSearchCode(question),false);
});

test('generic technical music-platform questions search the streaming repository', () => {
  const file=(repo)=>({repo,name:'app.py',path:'app.py',summary:'music technology stack',content:'music technology stack',keywords:['technology','stack']});
  const index={files:[file('PapzinCrew-Music-Streaming-Platform'),file('Arc-ZARDIAN')]};
  for (const question of ['What technology powers his music streaming platform?','What stack does his music site use?']) {
    assert.equal(search.shouldSearchCode(question),true);
    assert.ok(search.searchCode(question,5,index).results.every(x=>x.repo==='PapzinCrew-Music-Streaming-Platform'));
  }
});
test('a model-specific forbidden response retries the next free model', async () => {
  const saved={...process.env}; const original=global.fetch; let calls=0;
  process.env.OPENROUTER_API_KEY='test'; delete process.env.CHAT_ALLOW_PAID_PROVIDERS;
  global.fetch=async()=>++calls===1?{ok:false,status:403,json:async()=>({error:{code:403}})}:{ok:true,status:200,json:async()=>({choices:[{message:{content:'Reply'}}]})};
  try { assert.equal((await requestReply('Prompt','Question')).reply,'Reply'); assert.equal(calls,2); }
  finally { process.env=saved; global.fetch=original; }
});

test('runtime timing and descriptive feature aliases do not become portfolio milestones or peers', () => {
  for (const question of ['When does the Python backend refresh its cache?','When is the Python API available?']) assert.doesNotMatch(portfolioReply(question).reply,/2022/);
  const file=(repo,content)=>({repo,name:'app.py',path:'app.py',summary:'comment scope',content,keywords:['comment','scope']});
  const index={files:[file('Arc-ZARDIAN','Arc-ZARDIAN comment scope'),file('Comment-Scope','Comment-Scope comment scope')]};
  assert.ok(search.searchCode('Does Arc-ZARDIAN limit comment scope?',5,index).results.every(x=>x.repo==='Arc-ZARDIAN'));
  assert.ok(search.searchCode('Compare Arc-ZARDIAN and Comment-Scope',5,index).results.some(x=>x.repo==='Comment-Scope'));
});

test('lowercase explicit identifiers remain scoped while generic feature wording stays excluded', () => {
  const file=(repo,content)=>({repo,name:'app.py',path:'app.py',summary:'comment scope',content,keywords:['comment','scope']});
  const index={files:[file('Arc-ZARDIAN','arc-zardian comment scope'),file('Comment-Scope','comment scope')]};
  const result=search.searchCode('Does arc-zardian limit comment scope?',5,index).results;
  assert.ok(result.length>0);
  assert.ok(result.every(x=>x.repo==='Arc-ZARDIAN'));
});

test('VisualPro award questions identify its documented event rather than the generic project list', () => {
  assert.match(portfolioReply('Which hackathon did VisualPro win?').reply, /first place at the WebGPU Hackathon/);
  assert.match(portfolioReply('Tell me about his hackathon wins').reply, /VisualPro won the WebGPU Hackathon/);
  assert.doesNotMatch(portfolioReply('Tell me about his hackathon wins').reply, /three/);
});

test('VisualPro fallback recognises plural awards and keeps technical hackathon questions on projects', () => {
  for (const question of ["Tell me about VisualPro's wins", 'Which awards did VisualPro receive?']) {
    assert.match(portfolioReply(question).reply, /first place at the WebGPU Hackathon/);
  }
  for (const question of ['What technologies did VisualPro use in the hackathon?', 'How was VisualPro built for the hackathon?']) {
    assert.match(portfolioReply(question).reply, /WebGPU and Three\.js for 3D data visualisation/);
    assert.match(portfolioReply(question).reply, /Node\.js API endpoints and SQLite storage/);
  }
});

test('VisualPro overview covers first-place wording and technical questions with winner descriptors', () => {
  for (const question of ['Did VisualPro place first at the WebGPU Hackathon?', 'Was VisualPro first at the WebGPU Hackathon?', 'What technologies did the VisualPro hackathon winner use?', 'How was the award-winning VisualPro project built?']) {
    const reply = portfolioReply(question).reply;
    assert.match(reply, /first place at the WebGPU Hackathon/);
    assert.match(reply, /WebGPU and Three\.js/);
    assert.match(reply, /Node\.js API endpoints and SQLite storage/);
  }
});

test('new project fallback explains the recovery boundary and demo setup requirements', () => {
  const handoff = portfolioReply('Tell me about Agent Handoff Kit').reply;
  assert.match(handoff, /local database, not external APIs/);
  assert.match(portfolioReply('Tell me about AgentOps Mobile Command Center').reply, /live integrations require configuration/);
  assert.match(portfolioReply('What does ChatSnap-Extractor do?').reply, /messages, timestamps and emojis/);
});

 test('named project answers take precedence over employer context and accept spaced Agent Ops', () => {
  assert.match(portfolioReply('What technologies did he use for ChatSnap-Extractor at Next Sapien?').reply, /Django, YOLO and PaddleOCR/);
  assert.match(portfolioReply('How does Agent Ops work?').reply, /FastAPI dashboard/);
});

test('named project queries preserve availability, dates and Telegram implementation evidence', () => {
  assert.match(portfolioReply('Is the Agent Handoff Kit demo available?').reply, /durable checkpoint/);
  assert.match(portfolioReply('Is AgentOps Mobile Command Center available?').reply, /live integrations require configuration/);
  assert.match(portfolioReply('When did he build Chat Snap Extractor at Next Sapien?').reply, /December 2023 to January 2024/);
  const index = { files: [{repo:'agentops-mobile-command-center',name:'commands.py',path:'telegram/commands.py',summary:'Telegram commands',content:'AgentOps commands implementation Telegram',keywords:['agentops','commands']}] };
  assert.equal(search.searchCode('How are AgentOps commands implemented?',5,index).results.length,1);
});

test('short recovery name and contextual agent ops wording resolve to the intended project', () => {
 assert.match(portfolioReply('How does Agent Handoff work?').reply, /durable checkpoint/);
 assert.doesNotMatch(portfolioReply('How are agent ops handled in PapzinAI?').reply, /AgentOps Mobile Command Center connects/);
 const index={files:[{repo:'agent-handoff-kit',name:'worker.py',path:'worker.py',summary:'Agent Handoff recovery',content:'Agent Handoff durable worker',keywords:['handoff']},{repo:'agentops-mobile-command-center',name:'main.py',path:'main.py',summary:'agent ops',content:'agent ops handled',keywords:['agent','ops']}]};
 assert.equal(search.searchCode('How does Agent Handoff work?',5,index).results[0].repo,'agent-handoff-kit');
 assert.equal(search.searchCode('How are agent ops handled in PapzinAI?',5,index).results.length,0);
});

test('feature mentions do not hijack a named project subject', () => {
 assert.match(portfolioReply('Does AgentOps have a Task Tracker?').reply,/AgentOps Mobile Command Center connects/);
 assert.match(portfolioReply('Does Agent Ops have a Task Tracker?').reply,/AgentOps Mobile Command Center connects/);
 assert.doesNotMatch(portfolioReply('Does PapzinAI support agent handoff?').reply,/Agent Handoff Kit is/);
 const {namesAgentOps,namesAgentHandoff}=require('../netlify/functions/lib/agentops-name');
 assert.equal(namesAgentOps('How are agent ops handled in PapzinAI?'),false);
 assert.equal(namesAgentHandoff('Does PapzinAI support agent handoff?'),false);
 assert.equal(namesAgentHandoff('How does Agent Handoff work?'),true);
});

test('recovery alias normalization does not mistake relational feature wording for a project', () => {
 assert.match(portfolioReply('How does AgentHandoffKit work?').reply,/durable checkpoint/);
 assert.match(portfolioReply('Tell me about AgentHandoff').reply,/durable checkpoint/);
 assert.doesNotMatch(portfolioReply('Does PapzinAI integrate agent handoff support?').reply,/Agent Handoff Kit is/);
});

test('short project subjects survive for complements', () => {
 assert.match(portfolioReply('How does Agent Ops work for PapzinAI?').reply,/AgentOps Mobile Command Center connects/);
 assert.match(portfolioReply('How does Agent Handoff work for PapzinAI?').reply,/durable checkpoint/);
});

test('multi-project fallback explains both projects without inventing an integration', () => {
 const reply=portfolioReply('How does AgentOps integrate with Agent Handoff Kit?').reply;
 assert.match(reply,/FastAPI dashboard/);
 assert.match(reply,/durable checkpoint/);
 assert.match(reply,/does not establish an integration/);
});

test('mixed comparisons retain older project facts', () => {
 const tasks=portfolioReply('Compare AgentOps with Task Tracker').reply;
 assert.match(tasks,/FastAPI dashboard/);
 assert.match(tasks,/PostgreSQL/);
 const agents=portfolioReply('How does Agent Handoff differ from PapzinAI?').reply;
 assert.match(agents,/durable checkpoint/);
 assert.match(agents,/Hermes, OpenClaw/);
 assert.match(portfolioReply('Compare AgentOps with TruthGuard').reply,/Llama 3/);
});

test('comparison expansion shares source-search feature disambiguation', () => {
 const reply=portfolioReply('Does AgentOps integrate a task tracker?').reply;
 assert.match(reply,/FastAPI dashboard/);
 assert.doesNotMatch(reply,/Task Tracker:|PostgreSQL|does not establish an integration/);
});

test('referential comparisons retain the prior project in prepared answers', () => {
 const reply=portfolioReply('How does it compare to Agent Handoff?', [{role:'user',content:'Tell me about AgentOps'}]).reply;
 assert.match(reply,/FastAPI dashboard/);
 assert.match(reply,/durable checkpoint/);
});

 test('shorthand subjects and relational endpoints retain project identity', () => {
 for (const name of ['Agent Handoff','Agent Ops']) {
 assert.match(portfolioReply(`${name} for PapzinAI`).reply, /recovery prototype|Mobile Command Center connects/);
 const reply=portfolioReply(`Can PapzinAI connect to ${name}?`).reply;
 assert.match(reply,/PapzinAI:/);
 assert.match(reply,/does not establish an integration/);
 }
 assert.doesNotMatch(portfolioReply('Compare AgentOps with RAG-PDF-Chatbot').reply,/His skills include/);
 });

test('ChatSnap comparison keeps its prepared implementation facts', () => {
 assert.match(portfolioReply('Compare ChatSnap with AgentOps').reply,/Django, YOLO and PaddleOCR/);
});

test('generic follow-up preserves resolved comparison subjects and music facts', () => {
 const reply=portfolioReply('Tell me more',[{role:'user',content:'Tell me about AgentOps'},{role:'user',content:'How does it compare to Agent Handoff?'}]).reply;
 assert.match(reply,/AgentOps Mobile Command Center:/);
 assert.match(reply,/Agent Handoff Kit:/);
 assert.match(portfolioReply('Compare AgentOps with Papzin & Crew').reply,/online radio and custom mix requests/);
});

test('possessive wording keeps an explicit project topic switch', () => {
 const history=[{role:'user',content:'Tell me about ChatSnap'}];
 assert.equal(search.codeQuery('How does AgentOps handle its commands?',history),'How does AgentOps handle its commands?');
 assert.doesNotMatch(portfolioReply('How does AgentOps handle its commands?',history).reply,/ChatSnap/);
});

test('descriptive feature wording does not create a relational project', () => {
 assert.deepEqual(require('../netlify/functions/lib/project-matching').matchingProjects('Does AgentOps integrate a comment scope setting?').map(p=>p.repo),['agentops-mobile-command-center']);
 assert.doesNotMatch(portfolioReply('Does AgentOps integrate a comment scope setting?').reply,/Comment-Scope:/);
});

test('difference wording and leading possessives retain both comparison projects', () => {
 const comparison=portfolioReply('How do PapzinAI and Agent Ops differ?').reply;
 assert.match(comparison,/PapzinAI:/);
 assert.match(comparison,/AgentOps Mobile Command Center:/);
 const reply=portfolioReply('How does its architecture compare to Agent Handoff?',[{role:'user',content:'Tell me about AgentOps'}]).reply;
 assert.match(reply,/AgentOps Mobile Command Center:/);
 assert.match(reply,/Agent Handoff Kit:/);
});

test('project relationships distinguish features, identifiers and prior subjects', () => {
 const matching=require('../netlify/functions/lib/project-matching').matchingProjects;
 assert.deepEqual(matching('Does AgentOps integrate case management AI features?').map(p=>p.repo),['agentops-mobile-command-center']);
 assert.deepEqual(matching('Compare AgentOps with PapzinAI-Task-Tracker').map(p=>p.repo),['PapzinAI-Task-Tracker','agentops-mobile-command-center']);
 const reply=portfolioReply('How does AgentOps relate to it?',[{role:'user',content:'Tell me about ChatSnap'}]).reply;
 assert.match(reply,/ChatSnap-Extractor:/);
 assert.match(reply,/does not establish an integration/);
 const index={files:[{repo:'agentops-mobile-command-center',name:'README.md',keywords:['agentops'],path:'README.md',content:'AgentOps Telegram commands',summary:'AgentOps Telegram commands'},{repo:'ChatSnap-Extractor',name:'README.md',keywords:['chatsnap'],path:'README.md',content:'ChatSnap project',summary:'ChatSnap project'}]};
 assert.ok(search.searchCode('Compare AgentOps with his other projects',5,index).results.some(f=>f.repo==='agentops-mobile-command-center'));
});

test('ordinary multi-project requests include every explicit subject', () => {
 for(const message of ['Tell me about AgentOps and TruthGuard','Tell me about AgentOps, TruthGuard']) {
 const reply=portfolioReply(message).reply;
 assert.match(reply,/AgentOps Mobile Command Center:/);
 assert.match(reply,/TruthGuard:/);
 }
});

test('broad peer requests state fallback limits and project lists ignore casing', () => {
 for(const message of ['Compare AgentOps with his other projects','What other projects are there besides Agent Handoff?']) {
 assert.match(portfolioReply(message).reply,/Other portfolio projects include/);
 assert.match(portfolioReply(message).reply,/cannot perform a detailed comparison across unnamed projects/);
 }
 const matching=require('../netlify/functions/lib/project-matching').matchingProjects;
 for(const message of ['Tell me about Case Management AI and AgentOps','Tell me about Comment Scope and AgentOps']) {
 assert.equal(matching(message).length,2);
 assert.match(portfolioReply(message).reply,/prepared guide does not have a detailed overview/);
 }
});

test('ordinary relationships and broad comparisons retain every named subject', () => {
 const reply=portfolioReply('How does AgentOps work with it?',[{role:'user',content:'Tell me about ChatSnap'}]).reply;
 assert.match(reply,/ChatSnap-Extractor:/);
 assert.match(reply,/AgentOps Mobile Command Center:/);
 assert.match(reply,/does not establish an integration/);
 const broad=portfolioReply('Compare AgentOps and Agent Handoff with his other projects').reply;
 assert.match(broad,/AgentOps Mobile Command Center:/);
 assert.match(broad,/Agent Handoff Kit:/);
 const file=(path,content)=>({repo:'Arc-ZARDIAN',name:path,path,summary:content,content,keywords:['arc','zardian']});
 const results=search.searchCode('Explain Arc-ZARDIAN implementation',5,{files:[file('app.py','Arc-ZARDIAN implementation'),file('docs/telegram-bot-setup.md','Arc-ZARDIAN Telegram setup')]}).results;
 assert.equal(results.length,1);
 assert.equal(results[0].path,'app.py');
});

test('project assistance handles contact, feature follow-ups and topic switches', () => {
 const history=[{role:'user',content:'Tell me about AgentOps'}];
 for(const message of ['How do Telegram commands work?','How are approvals handled?','How does model routing work?']) assert.match(portfolioReply(message,history).reply,/AgentOps Mobile Command Center connects/);
 assert.match(portfolioReply('How can I contact him about AgentOps?').reply,/l.fanampe@gmail.com/);
 const switched=portfolioReply('Is it possible to deploy AgentOps?',[{role:'user',content:'Tell me about ChatSnap'}]).reply;
 assert.doesNotMatch(switched,/ChatSnap/);
 assert.doesNotMatch(portfolioReply('Was AgentOps built at Next Sapien?').reply,/ChatSnap/);
 const broad=portfolioReply('Compare ChatSnap with his other projects').reply.split('Other portfolio projects include')[1];
 assert.doesNotMatch(broad,/ChatSnap/);
});

test('application project collections do not expand portfolio peers', () => {
 const reply=portfolioReply('How does AgentOps retrieve all user projects?').reply;
 assert.match(reply,/AgentOps Mobile Command Center connects/);
 assert.doesNotMatch(reply,/Other portfolio projects include/);
});

test('feature contact words and excluded projects preserve user intent', () => {
 for(const message of ['Does AgentOps have an email notification feature?','How does AgentOps store contact information?']) {
 assert.match(portfolioReply(message).reply,/AgentOps Mobile Command Center connects/);
 assert.doesNotMatch(portfolioReply(message).reply,/l.fanampe@gmail.com/);
 }
 assert.doesNotMatch(portfolioReply('Tell me about AgentOps, not ChatSnap').reply,/ChatSnap/);
 assert.doesNotMatch(portfolioReply('Tell me about ChatSnap, not Agent Handoff').reply,/recovery prototype/);
 assert.equal(require('../netlify/functions/lib/project-matching').matchingProjects('Tell me about AgentOps, not ChatSnap').length,1);
});

test('person availability differs from project demo availability', () => {
 assert.match(portfolioReply('Is he available to work on AgentOps?').reply,/l.fanampe@gmail.com/);
 assert.doesNotMatch(portfolioReply('Is the AgentOps demo available?').reply,/l.fanampe@gmail.com/);
});

test('portfolio nouns, explicit email requests and project dates retain intent', () => {
 for(const message of ['What does AgentOps use in addition to Telegram?','What is AgentOps built with apart from FastAPI?']) assert.doesNotMatch(portfolioReply(message).reply,/Other portfolio projects/);
 for(const message of ['Can I email him about the AgentOps API?','What email should I use to ask about the AgentOps implementation?']) assert.match(portfolioReply(message).reply,/l.fanampe@gmail.com/);
 assert.match(portfolioReply('Is Agent Handoff Kit used by AgentOps?').reply,/does not establish an integration/);
 for(const message of ['When did he build AgentOps in Python?','When was Agent Handoff Kit built with Python?']) assert.doesNotMatch(portfolioReply(message).reply,/learning Python in 2022/);
});

test('generic implementation questions and non-project history remain unsupported', () => {
 assert.doesNotMatch(portfolioReply('How can I implement agent handoff in my worker?').reply,/recovery prototype/);
 assert.equal(require('../netlify/functions/lib/project-matching').matchingProjects('How can I implement agent handoff in my worker?').length,0);
 for(const content of ['How can I contact Letlhogonolo?','Tell me about his education','Tell me about his work experience']) {
 const reply=portfolioReply('How is authentication handled?',[{role:'user',content}]).reply;
 assert.match(reply,/cannot answer general questions/);
 }
});

test('conditional self-reference does not revive a previous project', () => {
 const history=[{role:'user',content:'Tell me about ChatSnap'}];
 assert.equal(search.codeQuery('Can AgentOps recover if it crashes?',history),'Can AgentOps recover if it crashes?');
 assert.doesNotMatch(portfolioReply('Can AgentOps recover if it crashes?',history).reply,/ChatSnap/);
 assert.match(portfolioReply('How does AgentOps compare to it?',history).reply,/ChatSnap-Extractor:/);
});

test('compact project identifiers share matching and prepared answers', () => {
 assert.match(portfolioReply('Tell me about ChatSnapExtractor').reply,/Django, YOLO and PaddleOCR/);
 assert.match(portfolioReply('Tell me about AgentOpsMobileCommandCenter').reply,/AgentOps Mobile Command Center connects/);
});

test('comma-separated project lists retain trailing short aliases', () => {
 assert.match(portfolioReply('Tell me about ChatSnap, Agent Ops').reply,/AgentOps Mobile Command Center:/);
 assert.match(portfolioReply('Tell me about AgentOps, Agent Handoff').reply,/Agent Handoff Kit:/);
});

test('relational endpoints retain trailing short project names', () => {
 assert.match(portfolioReply('How is ChatSnap related to Agent Ops?').reply,/AgentOps Mobile Command Center:/);
 assert.match(portfolioReply('Is ChatSnap built on Agent Handoff?').reply,/Agent Handoff Kit:/);
 assert.match(portfolioReply('Does ChatSnap depend on Agent Handoff?').reply,/does not establish an integration/);
});
