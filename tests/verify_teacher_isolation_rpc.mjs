import fs from 'fs';
import assert from 'assert';

let SUPABASE_ACCESS_TOKEN = process.env.SUPABASE_ACCESS_TOKEN;
if (!SUPABASE_ACCESS_TOKEN) {
  try {
    const envContent = fs.readFileSync('/home/antigravity/.env', 'utf8');
    const m = envContent.match(/SUPABASE_ACCESS_TOKEN=([^\s\r\n]+)/);
    if (m) SUPABASE_ACCESS_TOKEN = m[1];
  } catch (_) {}
}
const SUPABASE_PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'tyxmskdgbnrcaacwwkhi';

async function sqlQuery(query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/database/query`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query })
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`SQL query failed (${res.status}): ${txt}`);
  }
  return await res.json();
}

const keysRes = await fetch(`https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/api-keys`, {
  headers: { 'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}` }
});
const keys = await keysRes.json();
const serviceRole = keys.find((k) => k.name === 'service_role')?.api_key;
const anonKey = keys.find((k) => k.name === 'anon')?.api_key;

async function getJwtForEmail(email) {
  const linkRes = await fetch(`https://${SUPABASE_PROJECT_REF}.supabase.co/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: {
      'apikey': serviceRole,
      'Authorization': `Bearer ${serviceRole}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: 'magiclink', email })
  });
  const linkData = await linkRes.json();
  const getRes = await fetch(linkData.action_link, { redirect: 'manual' });
  const locationHeader = getRes.headers.get('location') || '';
  const hash = locationHeader.slice(locationHeader.indexOf('#') + 1);
  const params = new URLSearchParams(hash);
  return params.get('access_token');
}

async function callRpc(rpcName, payload, token) {
  const res = await fetch(`https://${SUPABASE_PROJECT_REF}.supabase.co/rest/v1/rpc/${rpcName}`, {
    method: 'POST',
    headers: {
      'apikey': anonKey,
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

const sId = '50b73af8-ec2a-4623-a516-e3ecd0d7da2c';
const tJuliaId = '6505416b-b98f-4615-a76d-24cb41220897';
const tAnaId = 'ad1dd498-09e5-46e3-9dee-f3b7a6a697a1';

console.log('1. Obtendo tokens JWT para Professores...');
const juliaToken = await getJwtForEmail('adm@contenty.com.br');
const anaToken = await getJwtForEmail('anacarolinecampanella@gmail.com');
assert.ok(juliaToken, 'Token da Julia deve ser gerado');
assert.ok(anaToken, 'Token da Ana deve ser gerado');
console.log('✓ Tokens JWT obtidos');

console.log('2. Criando aula de teste para Professora Julia...');
const leadRes = await sqlQuery(`INSERT INTO public.leads (school_id, name, status) VALUES ('${sId}', 'TESTE DEV Lead Iso', 'convertido') RETURNING id;`);
const leadId = leadRes[0].id;

const contractRes = await sqlQuery(`INSERT INTO public.contracts (school_id, lead_id, kind, status, template_html, terms) VALUES ('${sId}', '${leadId}', 'individual', 'signed', '<p>x</p>', '{"course": "Inglês", "lessons_count": 1, "teacher_id": "${tJuliaId}"}') RETURNING id;`);
const contractId = contractRes[0].id;

const lessonRes = await sqlQuery(`INSERT INTO public.calendar_lessons (school_id, contract_id, teacher_id, lesson_number, scheduled_date, original_date, start_time, original_time, duration_minutes, status) VALUES ('${sId}', '${contractId}', '${tJuliaId}', 1, '2026-11-20', '2026-11-20', '10:00:00', '10:00:00', 60, 'completed') RETURNING id;`);
const lessonId = lessonRes[0].id;
console.log(`✓ Aula criada: ${lessonId} associada à Prof Julia (${tJuliaId})`);

try {
  console.log('3. Testando acesso da Prof Julia ao report da sua própria aula...');
  const resJulia = await callRpc('lesson_report_get', { p_lesson: lessonId }, juliaToken);
  console.log('resJulia status and data:', resJulia.status, resJulia.data);
  assert.equal(resJulia.status, 200, 'Julia deve conseguir ler report da própria aula');
  console.log('✓ Prof Julia leu seu report com sucesso via RPC');

  console.log('4. Testando tentativa da Prof Ana ler report da aula da Prof Julia...');
  const resAnaGet = await callRpc('lesson_report_get', { p_lesson: lessonId }, anaToken);
  console.log('resAnaGet status and data:', resAnaGet.status, resAnaGet.data);
  assert.equal(resAnaGet.status, 400, 'Ana deve ser bloqueada ao ler aula da Julia');
  assert.ok(resAnaGet.data?.message?.includes('Acesso negado'), 'Mensagem deve indicar Acesso negado');
  console.log(`✓ Prof Ana foi bloqueada via RPC: "${resAnaGet.data?.message}"`);

  console.log('5. Testando tentativa da Prof Ana gravar report na aula da Prof Julia...');
  const resAnaUpsert = await callRpc('lesson_report_upsert', {
    p_lesson: lessonId,
    p_content: 'Tentativa indevida',
    p_homework: 'Lição indevida'
  }, anaToken);
  assert.equal(resAnaUpsert.status, 400, 'Ana deve ser bloqueada ao salvar report na aula da Julia');
  assert.ok(resAnaUpsert.data?.message?.includes('Acesso negado'), 'Mensagem deve indicar Acesso negado');
  console.log(`✓ Prof Ana foi bloqueada ao gravar via RPC: "${resAnaUpsert.data?.message}"`);

  console.log('\n========================================');
  console.log('ISOLAMENTO DE PROFESSORES VIA RPC 100% COMPROVADO!');
  console.log('========================================');
} finally {
  console.log('Limpando dados de teste...');
  await sqlQuery(`DELETE FROM public.calendar_lessons WHERE id = '${lessonId}';`);
  await sqlQuery(`DELETE FROM public.contracts WHERE id = '${contractId}';`);
  await sqlQuery(`DELETE FROM public.leads WHERE id = '${leadId}';`);
  console.log('✓ Limpeza concluída.');
}
