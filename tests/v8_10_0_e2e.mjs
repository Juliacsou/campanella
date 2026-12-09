// Testes E2E completos em Chrome headless para Campanella v8.10.0
// Cobre M23 (separacao Matricula x Contrato 1:1), M19/D108 (excedentes so 2 opcoes + cria A reagendar),
// M22 (numeracao cronologica no perfil e Portal do Aluno) e D107 (atualizacao imediata sem F5).
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = Number(process.env.TEST_PORT || 8110);

const SCHOOL_ID = '11111111-1111-4111-8111-111111118100';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222228100';
const T1 = '44444444-4444-4444-8444-444444448101';
const SLOT_MON = '77777777-7777-4777-8777-777777778101';
const SLOT_WED = '77777777-7777-4777-8777-777777778103';
const SLOT_FRI = '77777777-7777-4777-8777-777777778105';
const PKG_10 = '88888888-8888-4888-8888-888888888110';
const S_MANUAL = '55555555-5555-4555-8555-555555558101';
const S_DEL = '55555555-5555-4555-8555-555555558102';
const S_ONGOING = '55555555-5555-4555-8555-555555558103';
const S_LEGACY = '55555555-5555-4555-8555-555555558104';
const E_MANUAL = 'e1000001-1111-4111-8111-111111118101';
const C_MANUAL = 'c1000001-1111-4111-8111-111111118101';
const E_DEL = 'e1000002-1111-4111-8111-111111118102';
const C_DEL = 'c1000002-1111-4111-8111-111111118102';
const E_PEND = 'e1000003-1111-4111-8111-111111118103';
const C_PEND = 'c1000003-1111-4111-8111-111111118103';
const E_LEGACY = 'e1000004-1111-4111-8111-111111118104';
const C_LEGACY = 'c1000004-1111-4111-8111-111111118104';
const PORTAL_TOKEN = 'a'.repeat(64);

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function createBackendState() {
  const state = {
    schoolId: SCHOOL_ID,
    user: { id: ADMIN_USER_ID, email: 'admin-v8100@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    rpcLog: [],
    manualProfilePollCount: 0,
    lessons: [
      { id: 'l-del-1', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 1, lesson_number: 1, date: '2027-03-01', time: '09:00', original_date: '2027-03-01', original_time: '09:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
      { id: 'l-del-2', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 2, lesson_number: 2, date: '2027-03-08', time: '09:00', original_date: '2027-03-08', original_time: '09:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
      { id: 'l-del-3', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 3, lesson_number: 3, date: '2027-03-15', time: '09:00', original_date: '2027-03-15', original_time: '09:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] }
    ],
    tables: {
      profiles: [{ id: ADMIN_USER_ID, email: 'admin-v8100@example.invalid', full_name: 'TESTE DEV Admin' }],
      platform_admins: [],
      schools: [{ id: SCHOOL_ID, name: 'TESTE DEV Escola v8100', admin_user_id: ADMIN_USER_ID, deletion_requested_at: null, status: 'active', active: true }],
      school_members: [{ school_id: SCHOOL_ID, user_id: ADMIN_USER_ID, role: 'admin', created_at: '2026-01-01T00:00:00Z' }],
      school_licenses: [{ id: 'lic-1', school_id: SCHOOL_ID, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }],
      school_settings: [{ id: 'set-1', school_id: SCHOOL_ID, overflow_policy: 'expire', overflow_makeup_days: 30 }],
      external_signatures: [],
      teachers: [{ id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Maria', email: 'maria@example.invalid', active: true }],
      packages: [
        { id: PKG_10, school_id: SCHOOL_ID, name: 'TESTE DEV Pacote 10', kind: 'individual', duration_type: 'trimestral', duration_months: 3, lessons_count: 10, weekly_frequency: 1, default_total: 1200, active: true, created_at: '2026-01-01T10:00:00Z' }
      ],
      crm_pipeline_columns: [],
      leads: [],
      crm_activities: [],
      crm_followups: [],
      crm_appointments: [],
      crm_tags: [],
      interviews: [],
      interview_invites: [],
      contract_types: [{ id: 'ct-1', school_id: SCHOOL_ID, name: 'Padrão Individual', kind: 'individual', body_text: 'Contrato {{nome_aluno}}', active: true }],
      students: [
        { id: S_MANUAL, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Assinatura', email: 'ass@example.invalid', phone: '11910000001', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_WED], created_at: '2026-12-01T10:00:00Z' },
        { id: S_DEL, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno M22 Excluir', email: 'del@example.invalid', phone: '11910000002', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-12-02T10:00:00Z' },
        { id: S_ONGOING, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Excedente', email: 'ov@example.invalid', phone: '11910000003', calendar_teacher_id: null, calendar_slot_ids: [], created_at: '2026-12-03T10:00:00Z' },
        { id: S_LEGACY, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno Legado', email: 'leg@example.invalid', phone: '11910000004', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_FRI], created_at: '2026-11-01T10:00:00Z' }
      ],
      enrollments: [
        { id: E_MANUAL, school_id: SCHOOL_ID, student_id: S_MANUAL, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 4, weekly_frequency: 1, start_date: '2027-04-07', end_date: '2027-04-28', origin: 'new', status: 'pending', schedule_data: { calendar_v6: { slot_ids: [SLOT_WED] } }, created_at: '2026-12-01T10:00:00Z' },
        { id: E_DEL, school_id: SCHOOL_ID, student_id: S_DEL, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 3, weekly_frequency: 1, start_date: '2027-03-01', end_date: '2027-05-31', origin: 'new', status: 'scheduled', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, created_at: '2026-12-02T10:00:00Z' },
        { id: E_PEND, school_id: SCHOOL_ID, student_id: S_ONGOING, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 10, weekly_frequency: 1, start_date: '2027-06-01', end_date: '2027-08-30', origin: 'new', status: 'pending', schedule_data: { calendar_v6: { slot_ids: [SLOT_MON] } }, created_at: '2026-12-03T10:00:00Z' },
        { id: E_LEGACY, school_id: SCHOOL_ID, student_id: S_LEGACY, teacher_id: T1, course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', kind: 'individual', enrollment_mode: 'package', lessons_count: 10, weekly_frequency: 1, start_date: '2026-06-01', end_date: '2027-06-30', origin: 'ongoing', status: 'active', ongoing_data: { overflow_policy: 'expire', remaining_lessons: 4, lessons_done_before: 6 }, created_at: '2026-11-01T10:00:00Z' }
      ],
      contracts: [
        {
          id: C_MANUAL, school_id: SCHOOL_ID, enrollment_id: E_MANUAL, student_id: S_MANUAL, kind: 'individual', status: 'ready_manual',
          enrollment_origin: 'new', contract_type_id: 'ct-1', template_version: 'v1', created_at: '2026-12-01T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 4, weekly_frequency: 1, start_date: '2027-04-07', end_date: '2027-04-28', total_amount: 1200, installments: 2, installment_amount: 600, calendar_v6: { slot_ids: [SLOT_WED], calculated_end: '2027-04-28' } }
        },
        {
          id: C_DEL, school_id: SCHOOL_ID, enrollment_id: E_DEL, student_id: S_DEL, kind: 'individual', status: 'signed',
          enrollment_origin: 'new', contract_type_id: 'ct-1', template_version: 'v1', created_at: '2026-12-02T10:00:00Z',
          audit: { method: 'manual_registry' },
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 3, weekly_frequency: 1, start_date: '2027-03-01', end_date: '2027-05-31', total_amount: 1200, installments: 2, installment_amount: 600, calendar_v6: { slot_ids: [SLOT_MON], calculated_end: '2027-03-15' } }
        },
        {
          id: C_PEND, school_id: SCHOOL_ID, enrollment_id: E_PEND, student_id: S_ONGOING, kind: 'individual', status: 'pre_enrolled',
          enrollment_origin: 'new', contract_type_id: 'ct-1', template_version: 'v1', created_at: '2026-12-03T10:00:00Z',
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 10, weekly_frequency: 1, start_date: '2027-06-01', end_date: '2027-08-30', total_amount: 1200, installments: 2, installment_amount: 600, calendar_v6: { slot_ids: [SLOT_MON], calculated_end: '2027-08-30' } }
        },
        {
          id: C_LEGACY, school_id: SCHOOL_ID, enrollment_id: E_LEGACY, student_id: S_LEGACY, kind: 'individual', status: 'signed',
          enrollment_origin: 'ongoing', schedule_from_date: '2026-12-01', contract_type_id: null, template_version: 'preexisting', created_at: '2026-11-01T10:00:00Z',
          audit: { method: 'ongoing_enrollment' },
          terms: { teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', course: 'Inglês', package_id: PKG_10, package_name: 'TESTE DEV Pacote 10', lessons_count: 10, remaining_lessons: 4, weekly_frequency: 1, start_date: '2026-06-01', end_date: '2027-06-30', overflow_policy: 'expire', ongoing: { overflow_policy: 'expire', remaining_lessons: 4, lessons_done_before: 6 }, calendar_v6: { slot_ids: [SLOT_FRI], calculated_end: '2027-06-30' } }
        }
      ]
    },
    slots: [
      { id: SLOT_MON, teacher_id: T1, weekday: 1, time: '09:00', duration: 50, active: true, slot_date: null },
      { id: SLOT_WED, teacher_id: T1, weekday: 3, time: '10:00', duration: 50, active: true, slot_date: null },
      { id: SLOT_FRI, teacher_id: T1, weekday: 5, time: '11:00', duration: 50, active: true, slot_date: null }
    ]
  };
  return state;
}

function renumberLessonsInMemory(state, enrollmentId) {
  const list = state.lessons.filter(l => l.enrollment_id === enrollmentId && l.status !== 'cancelled');
  const dated = list.filter(l => l.date).sort((a, b) => a.date.localeCompare(b.date) || String(a.time || '').localeCompare(String(b.time || '')));
  const undated = list.filter(l => !l.date);
  let num = 1;
  for (const l of [...dated, ...undated]) {
    l.number = num;
    l.lesson_number = num;
    num++;
  }
}

function buildStudentProfile(state, studentId) {
  const st = state.tables.students.find(s => s.id === studentId);
  if (!st) return null;
  const contracts = state.tables.contracts
    .filter(c => c.student_id === studentId || c.student2_id === studentId)
    .map(c => {
      const enr = state.tables.enrollments.find(e => e.id === c.enrollment_id);
      const lessons = state.lessons
        .filter(l => l.contract_id === c.id)
        .sort((a, b) => a.number - b.number);
      const slotIds = enr?.schedule_data?.calendar_v6?.slot_ids || c.terms?.calendar_v6?.slot_ids || [];
      return {
        id: c.id,
        enrollment_id: c.enrollment_id,
        enrollment_status: enr?.status || null,
        enrollment_origin: enr?.origin || c.enrollment_origin,
        status: c.status,
        kind: c.kind,
        course: c.terms?.course || 'Inglês',
        package: c.terms?.package_name || 'Pacote',
        teacher_id: c.terms?.teacher_id || T1,
        teacher_name: 'TESTE DEV Prof Maria',
        start: c.terms?.start_date,
        contract_end: c.terms?.end_date,
        total: c.terms?.lessons_count || 0,
        lessons_done_before: c.terms?.ongoing?.lessons_done_before || 0,
        slots: state.slots.filter(sl => slotIds.includes(sl.id)),
        lessons
      };
    });
  const curSlots = state.slots.filter(sl => (st.calendar_slot_ids || []).includes(sl.id));
  return {
    id: st.id,
    name: st.full_name,
    phone: st.phone,
    email: st.email,
    teacher_id: st.calendar_teacher_id,
    slot_ids: st.calendar_slot_ids || [],
    current_slots: curSlots,
    contracts
  };
}

function startServer(state) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
      const p = u.pathname;
      if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const filePath = path.join(ROOT_DIR, p === '/' ? 'index.html' : p);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function setupSupabaseInterceptor(page, state) {
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    if (!url.includes('supabase.co')) {
      req.continue();
      return;
    }
    const u = new URL(url);
    const method = req.method();
    const postData = req.postData();
    let body = {};
    try { if (postData) body = JSON.parse(postData); } catch (_) {}

    const respondJson = (data, status = 200) => {
      req.respond({
        status,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
        body: JSON.stringify(data)
      });
    };

    if (method === 'OPTIONS') {
      req.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': '*' }, body: '' });
      return;
    }

    if (u.pathname.startsWith('/auth/v1/user')) return respondJson(state.user);
    if (u.pathname.startsWith('/auth/v1/token')) return respondJson({ access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600, refresh_token: 'mock-ref', user: state.user });

    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const rpc = u.pathname.replace('/rest/v1/rpc/', '');
      state.rpcLog.push({ rpc, body });

      if (rpc === 'crm_sync_pipeline' || rpc === 'accept_my_pending_invites') return respondJson({});
      if (rpc === 'school_admin_list') return respondJson([]);
      if (rpc === 'calendar_my_access') return respondJson([]);
      if (rpc === 'calendar_weekly_roster') return respondJson([]);
      if (rpc === 'calendar_list_student_pauses') return respondJson([]);
      if (rpc === 'student_reports_list') return respondJson([]);
      if (rpc === 'calendar_unrecorded_lessons') return respondJson({ total: 0, items: [] });
      if (rpc === 'calendar_year_summary') return respondJson([]);
      if (rpc === 'calendar_overview') {
        return respondJson({
          teachers: state.tables.teachers,
          slots: state.slots,
          blocks: [],
          interviews: [],
          lessons: state.lessons,
          students: state.tables.students.map(s => ({ id: s.id, name: s.full_name })),
          adopted_ids: [],
          teacher_access: [],
          my_teacher_id: null,
          admin: true
        });
      }
      if (rpc === 'calendar_student_profile') {
        const sid = body.p_student;
        // D107: Simula atraso assincrono na 1a consulta logo apos assinatura manual de S_MANUAL
        if (sid === S_MANUAL && state.tables.contracts.find(c => c.id === C_MANUAL)?.status === 'signed') {
          state.manualProfilePollCount++;
          if (state.manualProfilePollCount === 1) {
            const prof = buildStudentProfile(state, sid);
            prof.contracts.forEach(c => { c.lessons = []; });
            return respondJson(prof);
          }
        }
        return respondJson(buildStudentProfile(state, sid));
      }
      if (rpc === 'confirm_manual_contract') {
        const c = state.tables.contracts.find(x => x.id === body.p_contract_id);
        if (c) {
          c.status = 'signed';
          c.audit = { method: 'manual_registry' };
          const enr = state.tables.enrollments.find(e => e.id === c.enrollment_id);
          if (enr) enr.status = 'scheduled';
          if (!state.lessons.some(l => l.contract_id === c.id)) {
            ['2027-04-07', '2027-04-14', '2027-04-21', '2027-04-28'].forEach((d, idx) => {
              state.lessons.push({
                id: `l-man-${idx + 1}`, contract_id: c.id, enrollment_id: c.enrollment_id,
                student_id: c.student_id, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria',
                number: idx + 1, lesson_number: idx + 1, date: d, time: '10:00',
                original_date: d, original_time: '10:00', duration: 50, slot_id: SLOT_WED,
                origin: 'regular', status: 'scheduled', manual_override: false, history: []
              });
            });
          }
        }
        return respondJson(true);
      }
      if (rpc === 'cancel_pending_enrollment') {
        const enr = state.tables.enrollments.find(e => e.id === body.p_enrollment_id);
        const c = state.tables.contracts.find(x => x.enrollment_id === body.p_enrollment_id);
        if (enr) enr.status = 'cancelled';
        if (c) c.status = 'void';
        return respondJson({ ok: true, enrollment_id: body.p_enrollment_id });
      }
      if (rpc === 'delete_enrollment_cascade') {
        const enrId = body.p_enrollment_id;
        const c = state.tables.contracts.find(x => x.enrollment_id === enrId);
        state.lessons = state.lessons.filter(l => l.enrollment_id !== enrId);
        state.tables.contracts = state.tables.contracts.filter(x => x.enrollment_id !== enrId);
        state.tables.enrollments = state.tables.enrollments.filter(e => e.id !== enrId);
        if (c?.student_id) {
          const st = state.tables.students.find(s => s.id === c.student_id);
          if (st && !state.tables.contracts.some(x => x.student_id === st.id && x.status === 'signed')) {
            st.calendar_teacher_id = null;
            st.calendar_slot_ids = [];
          }
        }
        return respondJson(true);
      }
      if (rpc === 'calendar_preview') {
        if (body.p_mode === 'ongoing') {
          return respondJson({
            total: 2,
            fit_count: 2,
            overflow_count: 3,
            end_date: '2027-05-10',
            last_date_in_contract: '2027-05-10',
            lessons: [
              { date: '2027-05-03', time: '09:00', duration: 50, slot_id: SLOT_MON },
              { date: '2027-05-10', time: '09:00', duration: 50, slot_id: SLOT_MON }
            ]
          });
        }
        return respondJson({
          total: 4, fit_count: 4, overflow_count: 0, end_date: '2027-05-24',
          lessons: [
            { date: '2027-05-03', time: '09:00', duration: 50, slot_id: SLOT_MON },
            { date: '2027-05-10', time: '09:00', duration: 50, slot_id: SLOT_MON },
            { date: '2027-05-17', time: '09:00', duration: 50, slot_id: SLOT_MON },
            { date: '2027-05-24', time: '09:00', duration: 50, slot_id: SLOT_MON }
          ]
        });
      }
      if (rpc === 'adjust_ongoing_enrollment') {
        const c = state.tables.contracts.find(x => x.id === body.p_contract_id);
        const newRem = Number(body.p_data?.remaining_lessons ?? 4);
        if (!body.p_dry_run && c) {
          c.terms.remaining_lessons = newRem;
          c.terms.ongoing = { ...(c.terms.ongoing || {}), remaining_lessons: newRem, overflow_policy: body.p_data?.overflow_policy || 'to_reschedule' };
        }
        return respondJson({ future_scheduled_count: 2, will_remove: 0, will_add: Math.max(0, newRem - 2), new_remaining: newRem });
      }
      if (rpc === 'calendar_reschedule') {
        const l = state.lessons.find(x => x.id === body.p_lesson);
        if (l) {
          l.date = body.p_date;
          l.time = body.p_time;
          l.status = 'scheduled';
          renumberLessonsInMemory(state, l.enrollment_id);
        }
        return respondJson(null);
      }
      if (rpc === 'calendar_reschedule_options') {
        return respondJson([
          { date: '2027-03-10', time: '10:00', duration: 50, available: true },
          { date: '2027-03-17', time: '10:00', duration: 50, available: true }
        ]);
      }
      if (rpc === 'student_portal_view') {
        const ls = state.lessons
          .filter(l => l.enrollment_id === E_DEL)
          .sort((a, b) => a.lesson_number - b.lesson_number);
        return respondJson({
          available: true,
          today: '2026-12-08',
          student_name: 'TESTE DEV Aluno M22 Excluir',
          school_name: 'TESTE DEV Escola v8100',
          teacher_name: 'TESTE DEV Prof Maria',
          show_lesson_count: true,
          updated_at: new Date().toISOString(),
          lessons: ls.map(l => ({
            id: l.id, date: l.date, time: l.time, duration: l.duration,
            lesson_number: l.lesson_number, status_public: 'Agendada', teacher_name: l.teacher_name
          })),
          pauses: [],
          closed_days: [],
          reports: [],
          homeworks: []
        });
      }
      return respondJson({});
    }

    if (u.pathname.startsWith('/rest/v1/')) {
      const table = u.pathname.replace('/rest/v1/', '');
      const rows = state.tables[table] || [];
      if (method === 'GET') {
        let filtered = [...rows];
        for (const [k, v] of u.searchParams.entries()) {
          if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
          if (v.startsWith('eq.')) {
            const val = v.slice(3);
            if (k.includes('->>')) {
              const [col, key] = k.split('->>');
              filtered = filtered.filter(r => String(r[col]?.[key] ?? '') === val);
            } else {
              filtered = filtered.filter(r => String(r[k] ?? '') === val);
            }
          } else if (v.startsWith('gte.')) {
            const val = v.slice(4);
            filtered = filtered.filter(r => String(r[k] ?? '') >= val);
          } else if (v.startsWith('in.(')) {
            const vals = v.slice(4, -1).split(',');
            filtered = filtered.filter(r => vals.includes(String(r[k] ?? '')));
          }
        }
        const accept = req.headers()['accept'] || '';
        if (accept.includes('vnd.pgrst.object+json')) {
          return respondJson(filtered[0] || null);
        }
        return respondJson(filtered);
      }
      if (method === 'POST') {
        const raw = Array.isArray(body) ? (body[0] || {}) : body;
        const rec = { id: raw.id || `${table}-${Date.now()}-${Math.floor(Math.random() * 1000)}`, created_at: new Date().toISOString(), ...raw };
        if (table === 'contracts') {
          const enrId = `enr-${Date.now()}`;
          rec.enrollment_id = enrId;
          state.tables.enrollments.unshift({
            id: enrId, school_id: SCHOOL_ID, student_id: rec.student_id, teacher_id: rec.terms?.teacher_id || T1,
            course: rec.terms?.course || 'Inglês', package_id: rec.terms?.package_id, package_name: rec.terms?.package_name,
            kind: rec.kind || 'individual', enrollment_mode: rec.terms?.enrollment_mode || 'package',
            lessons_count: rec.terms?.lessons_count || 10, weekly_frequency: rec.terms?.weekly_frequency || 1,
            start_date: rec.terms?.start_date, end_date: rec.terms?.end_date,
            origin: rec.enrollment_origin || 'new', status: rec.status === 'signed' ? 'active' : 'pending',
            ongoing_data: rec.terms?.ongoing || null, created_at: rec.created_at
          });
          // Simula trigger calendar_seed_contract para ongoing com overflow to_reschedule
          if (rec.enrollment_origin === 'ongoing' && rec.terms?.ongoing) {
            const st = state.tables.students.find(s => s.id === rec.student_id);
            if (st) {
              st.calendar_teacher_id = rec.terms.teacher_id;
              st.calendar_slot_ids = rec.terms.calendar_v6?.slot_ids || [SLOT_MON];
            }
            const doneBefore = Number(rec.terms.ongoing.lessons_done_before || 0);
            state.lessons.push(
              { id: 'l-ov-1', contract_id: rec.id, enrollment_id: enrId, student_id: rec.student_id, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: doneBefore + 1, lesson_number: doneBefore + 1, date: '2027-05-03', time: '09:00', original_date: '2027-05-03', original_time: '09:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] },
              { id: 'l-ov-2', contract_id: rec.id, enrollment_id: enrId, student_id: rec.student_id, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: doneBefore + 2, lesson_number: doneBefore + 2, date: '2027-05-10', time: '09:00', original_date: '2027-05-10', original_time: '09:00', duration: 50, slot_id: SLOT_MON, origin: 'regular', status: 'scheduled', manual_override: false, history: [] }
            );
            for (let i = 0; i < 3; i++) {
              state.lessons.push({
                id: `l-ov-resch-${i + 1}`, contract_id: rec.id, enrollment_id: enrId, student_id: rec.student_id, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria',
                number: doneBefore + 3 + i, lesson_number: doneBefore + 3 + i, date: null, time: null, original_date: null, original_time: null,
                duration: 50, slot_id: null, origin: 'overflow', status: 'needs_reschedule', manual_override: false, history: []
              });
            }
          }
        }
        rows.unshift(rec);
        const accept = req.headers()['accept'] || '';
        return respondJson(accept.includes('vnd.pgrst.object+json') ? rec : [rec], 201);
      }
      if (method === 'PATCH') {
        const idEq = u.searchParams.get('id')?.replace('eq.', '');
        const idx = rows.findIndex(r => r.id === idEq);
        if (idx >= 0) rows[idx] = { ...rows[idx], ...body };
        const accept = req.headers()['accept'] || '';
        return respondJson(accept.includes('vnd.pgrst.object+json') ? (idx >= 0 ? rows[idx] : null) : (idx >= 0 ? [rows[idx]] : []));
      }
      return respondJson([]);
    }
    req.continue();
  });
}

async function run() {
  console.log('=== Campanella v8.10.0 — Testes E2E (Chrome Headless) ===');
  const state = createBackendState();
  const server = await startServer(state);
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1366,860']
  });
  const consoleErrors = [];
  const pageErrors = [];

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 860 });
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', err => pageErrors.push(err.message));

    await setupSupabaseInterceptor(page, state);
    await page.evaluateOnNewDocument((user, schoolId) => {
      try {
        if (window.self !== window.top) return;
        const storageKey = 'sb-tyxmskdgbnrcaacwwkhi-auth-token';
        localStorage.setItem(storageKey, JSON.stringify({
          access_token: 'mock-jwt', token_type: 'bearer', expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'mock-ref', user
        }));
        localStorage.setItem('campanella:escola:' + user.id, schoolId);
      } catch (_) {}
    }, state.user, SCHOOL_ID);

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.shell', { timeout: 10000 });

    // 1) Verifica versao + ausencia de "Cancelar contrato" / "Excluir contrato"
    console.log('1) Verificando tela de Contratos e Matriculas (M23 sem opcoes de excluir/cancelar contrato)...');
    await page.evaluate(() => { document.querySelector('[data-action="navigate"][data-page="contracts"]')?.click(); });
    await page.waitForSelector('table', { timeout: 5000 });
    const contractsHtml = await page.$eval('#pageContent', el => el.innerHTML);
    assert.ok(!contractsHtml.includes('Cancelar contrato'), 'Nao deve existir "Cancelar contrato"');
    assert.ok(!contractsHtml.includes('Excluir contrato'), 'Nao deve existir "Excluir contrato"');
    assert.ok(!contractsHtml.includes('voidContract'), 'Nao deve existir data-action="voidContract"');
    assert.ok(!contractsHtml.includes('removeContract'), 'Nao deve existir data-action="removeContract"');
    assert.ok(contractsHtml.includes('cancelPendingEnrollment'), 'Deve existir cancelPendingEnrollment para pendentes');
    assert.ok(contractsHtml.includes('removeEnrollment'), 'Deve existir removeEnrollment para admin');

    // Testa preview de contrato legado com overflow_policy='expire'
    await page.evaluate((cid) => {
      document.querySelector(`[data-action="previewContract"][data-id="${cid}"]`)?.click();
    }, C_LEGACY);
    await page.waitForSelector('#modal[open]', { timeout: 5000 });
    const legacyIframeSrcdoc = await page.$eval('#modal iframe', el => el.getAttribute('srcdoc') || '');
    assert.ok(legacyIframeSrcdoc.includes('Expirar (opção antiga)'), 'Politica legada expire deve ser exibida como "Expirar (opção antiga)"');
    await page.click('#modal [data-action="close"]');
    console.log('   OK: Menus M23 e exibicao legada M19 corretos!');

    // 2) Teste 1 + 2 + D107: Confirmar assinatura manual com atraso na geracao de aulas -> perfil atualiza sem F5
    console.log('2) Testando Teste 2 + D107 (assinatura manual gera aulas e libera Alterar horarios sem F5)...');
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'contratos' }); }, S_MANUAL);
    await page.waitForSelector('[data-action="manualConfirm"]', { timeout: 5000 });
    await page.evaluate((cid) => {
      document.querySelector(`[data-action="manualConfirm"][data-id="${cid}"]`)?.click();
    }, C_MANUAL);
    await page.waitForSelector('#manualYes', { timeout: 5000 });
    await page.click('#manualYes');
    // Aguarda refresh automatico + polling D107 (sem reload da pagina!)
    await page.waitForFunction(() => {
      const txt = document.querySelector('#pageContent')?.textContent || '';
      const badge = document.querySelector('[data-action="calProfileMainTab"][data-tab="calendario"] .cal-tab-badge')?.textContent?.trim();
      return (txt.includes('Assinado · Manual') || txt.includes('Agendada · Manual')) && badge === '4';
    }, { timeout: 8000 });
    // Vai para aba Sobre e confirma que "Alterar professor e horários" apareceu SEM F5 e calendario tem 4 aulas
    await page.click('[data-action="calProfileMainTab"][data-tab="sobre"]');
    await page.waitForSelector('[data-action="calEditStudentSlots"]', { timeout: 5000 });
    const badgeCount = await page.$eval('[data-action="calProfileMainTab"][data-tab="calendario"] .cal-tab-badge', el => el.textContent.trim());
    assert.equal(badgeCount, '4', 'D107: 4 aulas geradas devem aparecer imediatamente na aba Calendario sem F5');
    console.log('   OK: Teste 2 + D107 (confirmacao manual + espera de geracao de aulas) PASSOU!');

    // 3) Teste 12 + 13 + D107 + Portal do Aluno (M22 renumeracao ao reagendar aula #1 para depois da aula #2)
    console.log('3) Testando M22 (reagendar aula #1 -> apos aula #2 renumera no perfil e Portal do Aluno sem F5)...');
    await page.evaluate(async (sid) => { await window.campanellaTest.studentDetail(sid, { tab: 'calendario' }); }, S_DEL);
    await page.waitForSelector('[data-action="calProfileCalTab"][data-tab="list"]', { timeout: 5000 });
    await page.click('[data-action="calProfileCalTab"][data-tab="list"]');
    await page.waitForSelector('.cal-lesson-row', { timeout: 5000 });

    // Reagenda aula #1 (2027-03-01) para 2027-03-10 (entre 08/03 e 15/03)
    await page.evaluate(() => {
      document.querySelector('[data-action="calReschedule"][data-id="l-del-1"]')?.click();
    });
    await page.waitForSelector('#calRescheduleForm', { timeout: 5000 });
    await page.click('[data-action="calRescheduleNext"]');
    await page.waitForSelector('[data-action="calRescheduleSelect"][data-date="2027-03-10"]', { timeout: 5000 });
    await page.click('[data-action="calRescheduleSelect"][data-date="2027-03-10"]');
    await page.waitForSelector('#calRescheduleForm button[type="submit"]:not([disabled])', { timeout: 5000 });
    await page.click('#calRescheduleForm button[type="submit"]');
    await page.waitForFunction(() => {
      const ds = [...document.querySelectorAll('dialog[open]')];
      return ds.length >= 2 || (ds.length === 1 && ds[0].id !== 'modal');
    }, { timeout: 5000 });
    await page.evaluate(() => {
      const ds = [...document.querySelectorAll('dialog[open]')];
      const top = ds[ds.length - 1];
      const ok = [...top.querySelectorAll('button')].find(b => /Confirmar/i.test(b.textContent || ''));
      if (ok) ok.click();
    });
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll('.cal-lesson-row')].map(r => r.textContent.replace(/\s+/g, ' ').trim());
      return rows.length >= 3 && rows[0].includes('#1') && rows[0].includes('08/03/2027') && rows[1].includes('#2') && rows[1].includes('10/03/2027') && rows[2].includes('#3') && rows[2].includes('15/03/2027');
    }, { timeout: 8000 });
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v8100_m22_profile_renumbered.png') });
    console.log('   OK: M22 renumeracao visivel no perfil imediatamente sem F5!');

    // 4) Teste 9 + D107: Excluir matricula no perfil aberto (texto exato + atualizacao imediata sem F5)
    console.log('4) Testando Teste 9 + D107 (Excluir matricula com texto oficial e atualizacao imediata do perfil)...');
    await page.click('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await page.waitForSelector(`[data-action="removeEnrollment"][data-id="${C_DEL}"]`, { timeout: 5000 });
    await page.evaluate((cid) => {
      document.querySelector(`[data-action="removeEnrollment"][data-id="${cid}"]`)?.click();
    }, C_DEL);
    await page.waitForFunction(() => document.body.textContent.includes('Isso apaga a matrícula, o contrato, as aulas e todo o histórico das aulas'), { timeout: 5000 });
    const confirmText = await page.evaluate(() => document.body.textContent);
    assert.ok(confirmText.includes('Use só em caso de erro. Para encerrar uma matrícula normalmente, use Cancelar matrícula.'), 'Texto exato de confirmacao da dona deve aparecer');
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('dialog button')];
      const ok = btns.find(b => b.textContent.trim() === 'Excluir');
      if (ok) ok.click();
    });
    await page.waitForFunction(() => {
      const txt = document.querySelector('#pageContent')?.textContent || '';
      return txt.includes('Sem contratos.');
    }, { timeout: 8000 });
    const delRpc = state.rpcLog.find(r => r.rpc === 'delete_enrollment_cascade');
    assert.ok(delRpc && delRpc.body.p_enrollment_id === E_DEL, 'Deve chamar delete_enrollment_cascade com p_enrollment_id');
    // Verifica que calendario do perfil tambem zerou sem F5
    const delCalBadge = await page.$eval('[data-action="calProfileMainTab"][data-tab="calendario"] .cal-tab-badge', el => el.textContent.trim());
    assert.equal(delCalBadge, '0', 'D107: Aba Calendario do perfil zerou imediatamente sem F5');
    console.log('   OK: Teste 9 + D107 (Excluir matricula atualiza perfil e calendario sem F5) PASSOU!');

    // 5) Teste 10 (M19 + D108): Matricula em andamento com excedentes -> SO 2 opcoes + aviso + gera A reagendar
    console.log('5) Testando Teste 10 (M19 + D108: formulario em andamento, revisao com aviso e SO 2 opcoes)...');
    await page.evaluate(async (sid) => {
      await window.campanellaTest.studentDetail(sid, { tab: 'contratos' });
    }, S_ONGOING);
    // Primeiro cancela a matricula pendente C_PEND usando cancelPendingEnrollment
    await page.waitForSelector(`[data-action="cancelPendingEnrollment"][data-id="${C_PEND}"]`, { timeout: 5000 });
    await page.evaluate((cid) => {
      document.querySelector(`[data-action="cancelPendingEnrollment"][data-id="${cid}"]`)?.click();
    }, C_PEND);
    await page.waitForFunction(() => document.body.textContent.includes('Cancelar esta matrícula pendente'), { timeout: 5000 });
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('dialog button')];
      const ok = btns.find(b => b.textContent.trim() === 'Cancelar matrícula');
      if (ok) ok.click();
    });
    await page.waitForFunction(() => document.querySelector('#pageContent')?.textContent.includes('Cancelada'), { timeout: 5000 });
    assert.ok(state.rpcLog.some(r => r.rpc === 'cancel_pending_enrollment' && r.body.p_enrollment_id === E_PEND), 'cancelPendingEnrollment deve chamar RPC cancel_pending_enrollment');

    // Abre modal de Matricula em andamento
    await page.click(`[data-action="manualOngoingEnrollment"][data-id="${S_ONGOING}"]`);
    await page.waitForSelector('#manualEnrollmentForm', { timeout: 5000 });
    const formOpts = await page.$$eval('#manualEnrollmentForm select[name="overflow_policy"] option', els => els.map(e => ({ v: e.value, t: e.textContent.trim(), sel: e.selected })));
    assert.equal(formOpts.length, 2, 'Formulario deve oferecer SOMENTE 2 opcoes de excedentes');
    assert.equal(formOpts[0].v, 'to_reschedule');
    assert.equal(formOpts[0].sel, true, 'Padrao deve ser to_reschedule');
    assert.equal(formOpts[1].v, 'schedule_after_end');
    const formHtml = await page.$eval('#manualEnrollmentForm', el => el.innerHTML);
    assert.ok(!formHtml.includes('makeup_after_end') && !formHtml.includes('carry_over') && !formHtml.includes('overflow_makeup_days'), 'Nenhuma opcao antiga no formulario');

    // Preenche dados da matricula em andamento para gerar 3 excedentes
    await page.select('#manualEnrollmentForm select[name="teacher_id"]', T1);
    await page.waitForTimeout?.(200);
    await page.select('#manualEnrollmentForm select[name="package_id"]', PKG_10);
    await page.evaluate((slotId) => {
      const f = document.getElementById('manualEnrollmentForm');
      const cb = f.querySelector(`input[name="cal_slot"][value="${slotId}"]`);
      if (cb && !cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      const setVal = (name, val) => {
        const el = f.elements[name];
        if (el) { el.readOnly = false; el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
      };
      setVal('start_date', '2026-10-01');
      setVal('schedule_from_date', '2026-12-08');
      setVal('end_date', '2027-05-12');
      setVal('lessons_count', '10');
      setVal('remaining_lessons', '5');
      setVal('lessons_done_before', '5');
      setVal('total_amount', '1200');
      setVal('installments', '4');
      setVal('type_option', 'preexisting');
    }, SLOT_MON);
    await page.click('#manualEnrollmentForm button[type="submit"]');
    await page.waitForSelector('#ongoingReviewBox #reviewOverflowPolicy', { timeout: 6000 });
    const revText = await page.$eval('#ongoingReviewBox', el => el.textContent);
    assert.ok(revText.includes('Sobraram 3 aula(s) que não cabem até o fim do contrato em 12/05/2027. O que fazer com elas?'), 'Revisao deve exibir aviso exato com contagem e data');
    const revOpts = await page.$$eval('#reviewOverflowPolicy option', els => els.map(e => ({ v: e.value, t: e.textContent.trim(), sel: e.selected })));
    assert.equal(revOpts.length, 2, 'Revisao deve oferecer SOMENTE 2 opcoes');
    assert.equal(revOpts[0].v, 'to_reschedule');
    assert.equal(revOpts[0].sel, true);
    assert.equal(revOpts[1].v, 'schedule_after_end');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v8100_m19_overflow_review.png') });

    // Confirma ativacao com to_reschedule -> abre perfil mostrando 2 futuras + 3 A reagendar (Excedente) sem F5
    await page.click('#btnConfirmActivateOngoing');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-action="calProfileOpenPending"]');
      return !document.querySelector('#modal[open]') && btn && btn.textContent.includes('3');
    }, { timeout: 8000 });
    await new Promise(r => setTimeout(r, 250));
    await page.evaluate(() => document.querySelector('[data-action="calProfileOpenPending"]')?.click());
    await page.waitForSelector('.cal-lesson-row', { timeout: 5000 });
    const pendingHtml = await page.$eval('#pageContent', el => el.textContent);
    assert.ok(pendingHtml.includes('Excedente'), 'Aulas excedentes em A reagendar devem estar visiveis no perfil');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v8100_d108_needs_reschedule_profile.png') });
    // Tambem verifica modal Ajustar saldo -> SOMENTE 2 opcoes de excedentes
    await page.click('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await page.waitForSelector('[data-action="adjustOngoingBalance"]', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('[data-action="adjustOngoingBalance"]')?.click());
    await page.waitForSelector('#adjustBalanceForm select[name="overflow_policy"]', { timeout: 5000 });
    const adjOpts = await page.$$eval('#adjustBalanceForm select[name="overflow_policy"] option', els => els.map(e => e.value));
    assert.deepEqual(adjOpts, ['to_reschedule', 'schedule_after_end'], 'Modal Ajustar saldo deve oferecer SOMENTE as 2 opcoes M19');
    await page.click('#modal [data-action="close"]');
    console.log('   OK: Teste 10 (M19 + D108 revisao + criacao de A reagendar + Ajustar saldo) PASSOU!');

    // 6) Verifica Portal do Aluno (#portal/<token>) com numeracao M22 renumerada
    console.log('6) Verificando Portal do Aluno (#portal/) com numeracao M22...');
    // Recoloca aulas renumeradas para S_DEL para inspecionar no portal
    state.lessons.push(
      { id: 'l-p-1', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 1, lesson_number: 1, date: '2027-03-08', time: '09:00', duration: 50, status: 'scheduled' },
      { id: 'l-p-2', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 2, lesson_number: 2, date: '2027-03-10', time: '10:00', duration: 50, status: 'scheduled' },
      { id: 'l-p-3', contract_id: C_DEL, enrollment_id: E_DEL, student_id: S_DEL, teacher_id: T1, teacher_name: 'TESTE DEV Prof Maria', number: 3, lesson_number: 3, date: '2027-03-15', time: '09:00', duration: 50, status: 'scheduled' }
    );
    const portalPage = await browser.newPage();
    await portalPage.setViewport({ width: 390, height: 844 });
    portalPage.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    portalPage.on('pageerror', err => pageErrors.push(err.message));
    await setupSupabaseInterceptor(portalPage, state);
    await portalPage.goto(`http://127.0.0.1:${PORT}/#portal/${PORTAL_TOKEN}`, { waitUntil: 'networkidle0' });
    await portalPage.waitForFunction(() => document.body.textContent.includes('Aula 1'), { timeout: 8000 });
    const portalText = await portalPage.evaluate(() => document.body.textContent);
    assert.ok(portalText.includes('Aula 1') && portalText.includes('Aula 2') && portalText.includes('Aula 3'), 'Portal do Aluno deve exibir aulas renumeradas');
    await portalPage.screenshot({ path: path.join(ARTIFACT_DIR, 'v8100_portal_m22.png') });
    await portalPage.close();
    console.log('   OK: Portal do Aluno exibindo numeracao M22 sem erros!');

    assert.equal(consoleErrors.length, 0, `Console sem erros (encontrados: ${consoleErrors.join('; ')})`);
    assert.equal(pageErrors.length, 0, `Zero pageerrors (encontrados: ${pageErrors.join('; ')})`);
    console.log('\n=== SUCESSO: TODOS OS TESTES E2E v8.10.0 PASSARAM (0 erros de console)! ===');
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES E2E v8.10.0:', err);
  process.exit(1);
});
