// Testes E2E completos em Chrome headless para Campanella v8.9.10
// Cobre TODOS os 5 bugs + 2 verificacoes:
// D102, D104 (etiqueta/banner permanente vs temporaria + 2 aulas A reagendar + previa),
// D103 (race condition + 10 alternancias + skipped_dates + edicao manual),
// D98 (fechar gaveta apos Fechar negocio / Nao converteu),
// D106 (excluir contrato limpa horario do perfil),
// D96 (reload no meio da importacao 120 linhas + beforeunload + falha no meio de lote),
// D46 (Recorrencia em andamento e nova matricula nunca sobrescreve end_date preenchida).
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = Number(process.env.TEST_PORT || 8100);
const REPRO_V899 = process.env.REPRO_V899 === '1';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111810';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222222810';
const T1 = '44444444-4444-4444-8444-444444444811';
const S_D102 = '55555555-5555-4555-8555-555555555811';
const S_D106 = '55555555-5555-4555-8555-555555555812';
const C_D102 = '66666666-6666-4666-8666-666666666811';
const C_D106 = '66666666-6666-4666-8666-666666666812';
const COL_INIT = 'c0000001-1111-4111-8111-111111111810';
const COL_CONT = 'c0000002-1111-4111-8111-111111111810';
const SLOT_MON_08 = '77777777-7777-4777-8777-777777777808';
const SLOT_MON_09 = '77777777-7777-4777-8777-777777777809';
const SLOT_WED_09 = '77777777-7777-4777-8777-777777777813';
const PKG_ANU_40 = '88888888-8888-4888-8888-888888888840';
const LEAD_WON = '99999999-9999-4999-8999-999999999801';
const LEAD_LOST = '99999999-9999-4999-8999-999999999802';
const LEAD_MOVE = '99999999-9999-4999-8999-999999999803';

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
  // Gera 10 aulas em Seg 09:00 a partir de 2027-01-11 + 1 aula em 2027-04-19 (semana de Tiradentes) + 1 ultima aula em 2027-12-06 (= contract_end)
  const baseDates = [
    '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01', '2027-02-15', '2027-02-22',
    '2027-03-01', '2027-03-08', '2027-03-15', '2027-04-19', '2027-12-06'
  ];
  const d102Lessons = baseDates.map((d, idx) => ({
    id: `les-d102-${idx + 1}`,
    number: idx + 1,
    lesson_number: idx + 1,
    contract_id: C_D102,
    student_id: S_D102,
    teacher_id: T1,
    teacher_name: 'TESTE DEV Prof Ana',
    date: d,
    scheduled_date: d,
    time: '09:00',
    start_time: '09:00',
    original_date: d,
    original_time: '09:00',
    duration: 50,
    slot_id: SLOT_MON_09,
    manual_override: false,
    origin: 'regular',
    status: 'scheduled',
    history: []
  }));

  const state = {
    schoolId: SCHOOL_ID,
    user: { id: ADMIN_USER_ID, email: 'admin-v8910@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    rpcLog: [],
    directDeleteLog: [],
    importDelayMs: 0,
    importFailOnChunk: 0,
    importCallCounter: 0,
    previewDelays: {},
    tables: {
      profiles: [{ id: ADMIN_USER_ID, email: 'admin-v8910@example.invalid', full_name: 'TESTE DEV Admin' }],
      platform_admins: [],
      schools: [{ id: SCHOOL_ID, name: 'TESTE DEV Escola v8910', admin_user_id: ADMIN_USER_ID, deletion_requested_at: null, status: 'active', active: true }],
      school_members: [{ school_id: SCHOOL_ID, user_id: ADMIN_USER_ID, role: 'admin', created_at: '2026-01-01T00:00:00Z' }],
      school_licenses: [{ id: 'lic-1', school_id: SCHOOL_ID, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }],
      school_settings: [{ id: 'set-1', school_id: SCHOOL_ID, overflow_policy: 'expire', overflow_makeup_days: 30 }],
      external_signatures: [],
      teachers: [{ id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Ana', email: 'ana@example.invalid', active: true }],
      packages: [
        { id: PKG_ANU_40, school_id: SCHOOL_ID, name: 'TESTE DEV Anual 40 1x', kind: 'individual', duration_type: 'anual', duration_months: 12, lessons_count: 40, weekly_frequency: 1, default_total: 4000, active: true, created_at: '2026-01-01T10:00:00Z' }
      ],
      crm_pipeline_columns: [
        { id: COL_INIT, school_id: SCHOOL_ID, name: 'Novos Leads', position: 1, auto_trigger: 'lead_created', created_at: '2026-01-01T00:00:00Z' },
        { id: COL_CONT, school_id: SCHOOL_ID, name: 'Em Contato', position: 2, auto_trigger: 'first_contact', created_at: '2026-01-02T00:00:00Z' }
      ],
      leads: [
        { id: LEAD_WON, school_id: SCHOOL_ID, name: 'TESTE DEV Lead Fechar', phone: '11988880001', crm_source: 'Instagram', crm_service: 'Inglês', crm_column_id: COL_INIT, crm_outcome: 'open', status: 'novo', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' },
        { id: LEAD_LOST, school_id: SCHOOL_ID, name: 'TESTE DEV Lead Perder', phone: '11988880002', crm_source: 'Site', crm_service: 'Inglês', crm_column_id: COL_INIT, crm_outcome: 'open', status: 'novo', created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z' },
        { id: LEAD_MOVE, school_id: SCHOOL_ID, name: 'TESTE DEV Lead Mover', phone: '11988880003', crm_source: 'Indicação', crm_service: 'Inglês', crm_column_id: COL_INIT, crm_outcome: 'open', status: 'novo', created_at: '2026-12-03T10:00:00Z', updated_at: '2026-12-03T10:00:00Z' }
      ],
      crm_activities: [],
      crm_followups: [],
      crm_appointments: [],
      crm_tags: [],
      interviews: [],
      interview_invites: [],
      contract_types: [{ id: 'ct-1', school_id: SCHOOL_ID, name: 'Padrão Individual', kind: 'individual', body_text: 'Contrato {{nome_aluno}}', active: true }],
      students: [
        {
          id: S_D102, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno D102 D104', email: 'd102@example.invalid', phone: '11911118001',
          calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON_09], current_schedule: [{ day: 1, time: '09:00' }], current_weekly_days: [1], current_lesson_time: '09:00',
          created_at: '2026-11-01T10:00:00Z'
        },
        {
          id: S_D106, school_id: SCHOOL_ID, full_name: 'TESTE DEV Aluno D106', email: 'd106@example.invalid', phone: '11911118002',
          calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON_08], current_schedule: [{ day: 1, time: '08:00' }], current_weekly_days: [1], current_lesson_time: '08:00',
          created_at: '2026-11-02T10:00:00Z'
        }
      ],
      contracts: [
        {
          id: C_D102, school_id: SCHOOL_ID, enrollment_id: 'e1020000-1111-4111-8111-111111111811', student_id: S_D102, kind: 'individual', status: 'signed', enrollment_origin: 'new',
          terms: {
            teacher_id: T1, teacher_name: 'TESTE DEV Prof Ana', course: 'Inglês', package_id: PKG_ANU_40, package_name: 'TESTE DEV Anual 40 1x',
            enrollment_mode: 'package', start_date: '2027-01-11', end_date: '2027-12-06', lessons_count: 40, weekly_frequency: 1,
            total_amount: 4000, installments: 12, installment_amount: 333.33,
            calendar_v6: { slot_ids: [SLOT_MON_09], calculated_end: '2027-12-06' }
          },
          created_at: '2026-11-01T10:00:00Z'
        },
        {
          id: C_D106, school_id: SCHOOL_ID, enrollment_id: 'e1060000-1111-4111-8111-111111111812', student_id: S_D106, kind: 'individual', status: 'signed', enrollment_origin: 'new',
          terms: {
            teacher_id: T1, teacher_name: 'TESTE DEV Prof Ana', course: 'Inglês', package_id: PKG_ANU_40, package_name: 'TESTE DEV Anual 40 1x',
            enrollment_mode: 'package', start_date: '2027-01-11', end_date: '2027-12-06', lessons_count: 40, weekly_frequency: 1,
            total_amount: 4000, installments: 12, installment_amount: 333.33,
            calendar_v6: { slot_ids: [SLOT_MON_08], calculated_end: '2027-12-06' }
          },
          created_at: '2026-11-02T10:00:00Z'
        }
      ],
      calendar_slots: [
        { id: SLOT_MON_08, school_id: SCHOOL_ID, teacher_id: T1, weekday: 1, slot_date: null, time: '08:00', duration: 50, active: true },
        { id: SLOT_MON_09, school_id: SCHOOL_ID, teacher_id: T1, weekday: 1, slot_date: null, time: '09:00', duration: 50, active: true },
        { id: SLOT_WED_09, school_id: SCHOOL_ID, teacher_id: T1, weekday: 3, slot_date: null, time: '09:00', duration: 50, active: true }
      ],
      calendar_blocks: [
        { id: 'blk-carn', school_id: SCHOOL_ID, teacher_id: null, from: '2027-02-08', to: '2027-02-10', start_date: '2027-02-08', end_date: '2027-02-10', reason: 'Carnaval' },
        { id: 'blk-tira', school_id: SCHOOL_ID, teacher_id: null, from: '2027-04-21', to: '2027-04-21', start_date: '2027-04-21', end_date: '2027-04-21', reason: 'Tiradentes' },
        { id: 'blk-jul', school_id: SCHOOL_ID, teacher_id: null, from: '2027-07-05', to: '2027-08-01', start_date: '2027-07-05', end_date: '2027-08-01', reason: 'Recesso de julho' },
        { id: 'blk-procl', school_id: SCHOOL_ID, teacher_id: null, from: '2027-11-15', to: '2027-11-15', start_date: '2027-11-15', end_date: '2027-11-15', reason: 'Proclamação da República' }
      ],
      calendar_lessons: d102Lessons
    }
  };
  return state;
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}
function dowISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function fmtBR(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

async function handleMockRPC(st, fn, args) {
  st.rpcLog.push({ fn, args, at: Date.now() });

  if (fn === 'has_active_school_license') return true;
  if (fn === 'crm_sync_pipeline') return null;
  if (fn === 'school_admin_list') return { school_id: SCHOOL_ID, admins: [{ user_id: ADMIN_USER_ID, full_name: 'TESTE DEV Admin', email: 'admin-v8910@example.invalid', is_super: true }] };
  if (fn === 'calendar_my_access') return [];
  if (fn === 'calendar_weekly_roster') {
    return st.tables.students.flatMap(s => (s.calendar_slot_ids || []).map(sid => ({
      student_id: s.id, student_name: s.full_name, teacher_id: s.calendar_teacher_id, slot_id: sid
    })));
  }
  if (fn === 'calendar_list_student_pauses') return [];
  if (fn === 'student_reports_list') return [];
  if (fn === 'get_my_admin_schools') return st.tables.schools;
  if (fn === 'get_my_teacher_access') return [];
  if (fn === 'get_school_license_status') return { active: true, status: 'active', expires_on: '2028-12-31' };
  if (fn === 'calendar_overview') {
    const roster = st.tables.students.flatMap(s => (s.calendar_slot_ids || []).map(sid => ({
      student_id: s.id, student_name: s.full_name, teacher_id: s.calendar_teacher_id, slot_id: sid
    })));
    return {
      teachers: st.tables.teachers,
      slots: st.tables.calendar_slots,
      lessons: st.tables.calendar_lessons,
      blocks: st.tables.calendar_blocks,
      pauses: [],
      interviews: [],
      students: st.tables.students.map(s => ({ id: s.id, student_id: s.id, name: s.full_name, student_name: s.full_name, full_name: s.full_name, teacher_id: s.calendar_teacher_id, slot_ids: s.calendar_slot_ids })),
      roster,
      teacher_access: [],
      adopted_ids: []
    };
  }
  if (fn === 'calendar_year_summary') return { year: args.p_year || 2026, months: [] };
  if (fn === 'calendar_student_reports') return [];
  if (fn === 'calendar_student_profile') {
    const student = st.tables.students.find(s => s.id === args.p_student);
    if (!student) return null;
    const contracts = st.tables.contracts.filter(c => c.student_id === student.id || c.student2_id === student.id).map(c => ({
      id: c.id, kind: c.kind, status: c.status, enrollment_origin: c.enrollment_origin,
      teacher_id: c.terms.teacher_id, teacher_name: c.terms.teacher_name,
      course: c.terms.course, package: c.terms.package_name, total: c.terms.lessons_count,
      start: c.terms.start_date, contract_end: c.terms.end_date, terms: c.terms,
      slots: st.tables.calendar_slots.filter(sl => (c.terms?.calendar_v6?.slot_ids || []).includes(sl.id)),
      lessons: st.tables.calendar_lessons.filter(l => l.contract_id === c.id)
    }));
    const currentSlots = st.tables.calendar_slots.filter(sl => (student.calendar_slot_ids || []).includes(sl.id));
    return {
      id: student.id, name: student.full_name, teacher_id: student.calendar_teacher_id,
      slot_ids: student.calendar_slot_ids || [], current_slots: currentSlots,
      phone: student.phone, email: student.email, contracts
    };
  }
  if (fn === 'calendar_preview') {
    const start = args.p_start || '2027-01-11';
    const delay = Number(st.previewDelays[start] || 0);
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
    const slots = st.tables.calendar_slots.filter(s => (args.p_slots || []).includes(s.id));
    const mode = args.p_mode || 'package';
    const count = Number(args.p_count || 40);
    const endLim = args.p_end_date || null;
    const lessons = [];
    const skipped = [];
    let cur = start;
    for (let step = 0; step < 600; step++) {
      if (mode === 'recurrence' && endLim && cur > endLim) break;
      const dow = dowISO(cur);
      for (const sl of slots) {
        if (sl.weekday === dow) {
          const blk = st.tables.calendar_blocks.find(b => cur >= b.start_date && cur <= b.end_date);
          if (blk) {
            skipped.push({ date: cur, reason: blk.reason });
          } else {
            lessons.push({ date: cur, time: sl.time, duration: sl.duration, slot_id: sl.id });
            if (mode !== 'recurrence' && lessons.length >= count) break;
          }
        }
      }
      if (mode !== 'recurrence' && lessons.length >= count) break;
      cur = addDaysISO(cur, 1);
    }
    const lastDate = lessons.length ? lessons[lessons.length - 1].date : (endLim || start);
    return { lessons, end_date: lastDate, total: lessons.length, fit_count: lessons.length, overflow_count: 0, skipped_dates: skipped };
  }
  if (fn === 'calendar_preview_student_schedule_change') {
    const student = st.tables.students.find(s => s.id === args.p_student);
    const contract = st.tables.contracts.find(c => c.student_id === args.p_student && c.status === 'signed');
    const newSlot = st.tables.calendar_slots.find(sl => (args.p_slots || []).includes(sl.id));
    const fromDate = args.p_from_date || '2027-01-01';
    const untilDate = args.p_until_date || null;
    const contractEnd = contract?.terms?.end_date || null;
    const pendingItems = [];
    let willMove = 0;
    for (const l of st.tables.calendar_lessons.filter(x => x.contract_id === contract?.id && x.status === 'scheduled' && !x.manual_override && x.date >= fromDate && (!untilDate || x.date <= untilDate))) {
      const dow = dowISO(l.date);
      const mon = addDaysISO(l.date, dow === 0 ? -6 : 1 - dow);
      const cand = addDaysISO(mon, (newSlot.weekday === 0 ? 6 : newSlot.weekday - 1));
      const blk = st.tables.calendar_blocks.find(b => cand >= b.start_date && cand <= b.end_date);
      if (contractEnd && cand > contractEnd) {
        pendingItems.push({ lesson_number: l.lesson_number, old_date: l.date, old_time: l.time, reason: `novo dia na semana (${fmtBR(cand)}) ultrapassa o término do contrato (${fmtBR(contractEnd)})` });
      } else if (blk) {
        pendingItems.push({ lesson_number: l.lesson_number, old_date: l.date, old_time: l.time, reason: `bloqueio/feriado em ${fmtBR(cand)}: ${blk.reason}` });
      } else {
        willMove++;
      }
    }
    return { will_move: willMove, will_pending: pendingItems.length, pending_items: pendingItems, mode: untilDate ? 'temporary' : 'permanent' };
  }
  if (fn === 'calendar_update_student_schedule') {
    const student = st.tables.students.find(s => s.id === args.p_student);
    const contract = st.tables.contracts.find(c => c.student_id === args.p_student && c.status === 'signed');
    const newSlot = st.tables.calendar_slots.find(sl => (args.p_slots || []).includes(sl.id));
    const fromDate = args.p_from_date || '2027-01-01';
    const untilDate = args.p_until_date || null;
    const isTemp = Boolean(untilDate);
    const contractEnd = contract?.terms?.end_date || null;
    let updated = 0, pending = 0;
    for (const l of st.tables.calendar_lessons.filter(x => x.contract_id === contract?.id && x.status === 'scheduled' && !x.manual_override && x.date >= fromDate && (!untilDate || x.date <= untilDate))) {
      const dow = dowISO(l.date);
      const mon = addDaysISO(l.date, dow === 0 ? -6 : 1 - dow);
      const cand = addDaysISO(mon, (newSlot.weekday === 0 ? 6 : newSlot.weekday - 1));
      const blk = st.tables.calendar_blocks.find(b => cand >= b.start_date && cand <= b.end_date);
      const oldDate = l.date, oldTime = l.time;
      if ((contractEnd && cand > contractEnd) || blk) {
        const reason = (contractEnd && cand > contractEnd)
          ? `novo dia na semana (${fmtBR(cand)}) ultrapassa o término do contrato (${fmtBR(contractEnd)})`
          : `bloqueio/feriado em ${fmtBR(cand)}: ${blk.reason}`;
        l.status = 'needs_reschedule';
        l.date = null; l.scheduled_date = null; l.time = null; l.start_time = null; l.slot_id = null;
        l.history.push({ event: isTemp ? 'student_schedule_temp_changed' : 'student_schedule_changed', old_date: oldDate, old_time: oldTime, new_date: null, new_time: null, note: `Grade do aluno alterada a partir de ${fmtBR(fromDate)} (${reason})`, at: new Date().toISOString() });
        pending++;
      } else {
        l.date = cand; l.scheduled_date = cand; l.time = newSlot.time; l.start_time = newSlot.time; l.slot_id = newSlot.id;
        l.history.push({ event: isTemp ? 'student_schedule_temp_changed' : 'student_schedule_changed', old_date: oldDate, old_time: oldTime, new_date: cand, new_time: newSlot.time, note: isTemp ? `Alteracao temporaria (${fmtBR(fromDate)} a ${fmtBR(untilDate)})` : `Grade do aluno alterada a partir de ${fmtBR(fromDate)}`, at: new Date().toISOString() });
        updated++;
      }
    }
    if (!isTemp && student) {
      student.calendar_slot_ids = [...args.p_slots];
    }
    return { updated, pending, mode: isTemp ? 'temporary' : 'permanent', from_date: fromDate, until_date: untilDate };
  }
  if (fn === 'delete_contract_cascade' || fn === 'delete_enrollment_cascade') {
    const idx = st.tables.contracts.findIndex(c => c.id === args.p_contract_id || c.enrollment_id === args.p_enrollment_id);
    if (idx < 0) return false;
    const c = st.tables.contracts[idx];
    st.tables.contracts.splice(idx, 1);
    st.tables.calendar_lessons = st.tables.calendar_lessons.filter(l => l.contract_id !== c.id);
    if (!REPRO_V899) {
      // Simula comportamento corrigido da migration 53 (D106)
      for (const sid of [c.student_id, c.student2_id].filter(Boolean)) {
        const remaining = st.tables.contracts.find(x => (x.student_id === sid || x.student2_id === sid) && ['signed', 'pre_enrolled', 'ready_manual'].includes(x.status));
        const stu = st.tables.students.find(s => s.id === sid);
        if (stu && !remaining) {
          stu.calendar_teacher_id = null;
          stu.calendar_slot_ids = [];
          stu.current_schedule = null;
          stu.current_weekly_days = null;
          stu.current_lesson_time = null;
        }
      }
    }
    return true;
  }
  if (fn === 'crm_import_leads') {
    st.importCallCounter++;
    const callNo = st.importCallCounter;
    if (st.importDelayMs > 0) await new Promise(r => setTimeout(r, st.importDelayMs));
    if (st.importFailOnChunk > 0 && callNo === st.importFailOnChunk) {
      const err = new Error('Falha simulada de rede/banco no lote ' + callNo);
      err.isRpcError = true;
      throw err;
    }
    const rows = Array.isArray(args.p_rows) ? args.p_rows : [];
    // Transacao atomica por lote (so persiste o lote inteiro de uma vez)
    const toInsertLeads = [];
    const toInsertActs = [];
    let duplicates = 0;
    for (const r of rows) {
      const dup = st.tables.leads.some(l => (r.crm_origin_ref && l.crm_origin_ref === r.crm_origin_ref) || (l.name.toLowerCase() === String(r.name || '').toLowerCase() && l.phone && r.phone && l.phone === r.phone));
      if (dup) { duplicates++; continue; }
      const lid = `imp-lead-${st.tables.leads.length + toInsertLeads.length + 1}`;
      toInsertLeads.push({
        id: lid, school_id: SCHOOL_ID, name: r.name, phone: r.phone || null,
        crm_origin_ref: r.crm_origin_ref || null, crm_source: r.crm_source || null,
        crm_service: r.crm_service || 'Inglês',
        crm_outcome: r.crm_outcome || 'open',
        crm_column_id: (r.crm_outcome || 'open') === 'open' ? COL_INIT : null,
        status: 'novo', created_at: new Date().toISOString(), updated_at: new Date().toISOString()
      });
      toInsertActs.push({
        id: `imp-act-${st.tables.crm_activities.length + toInsertActs.length + 1}`,
        school_id: SCHOOL_ID, lead_id: lid, kind: 'import', title: 'Lead importado por CSV', details: '', occurred_at: new Date().toISOString()
      });
    }
    st.tables.leads.push(...toInsertLeads);
    st.tables.crm_activities.push(...toInsertActs);
    return { imported: toInsertLeads.length, duplicates, failed: [], warnings: [] };
  }
  return {};
}

function buildShimScript() {
  return `
const API = async (path, payload) => {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
};

class Query {
  constructor(table) { this.table = table; this.op = 'select'; this.filters = []; this.payload = null; this.singleMode = false; }
  select() { return this; }
  eq(col, val) { this.filters.push({ op: 'eq', col, val }); return this; }
  in(col, vals) { this.filters.push({ op: 'in', col, val: vals }); return this; }
  is(col, val) { this.filters.push({ op: 'is', col, val }); return this; }
  neq(col, val) { this.filters.push({ op: 'neq', col, val }); return this; }
  order() { return this; }
  range() { return this; }
  limit() { return this; }
  single() { this.singleMode = true; return this; }
  maybeSingle() { this.singleMode = true; return this; }
  insert(payload) { this.op = 'insert'; this.payload = payload; return this; }
  update(payload) { this.op = 'update'; this.payload = payload; return this; }
  delete() { this.op = 'delete'; return this; }
  async exec() {
    return API('/__mock_rest', { table: this.table, op: this.op, filters: this.filters, payload: this.payload, singleMode: this.singleMode });
  }
  then(resolve, reject) { return this.exec().then(resolve, reject); }
}

const sessionUser = { id: '${ADMIN_USER_ID}', email: 'admin-v8910@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } };
export function createClient() {
  return {
    auth: {
      async getSession() { return { data: { session: { user: sessionUser, access_token: 'mock' } }, error: null }; },
      async getUser() { return { data: { user: sessionUser }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { return { error: null }; }
    },
    from(table) { return new Query(table); },
    async rpc(fn, args = {}) {
      return API('/__mock_rpc', { fn, args });
    },
    storage: { from() { return { upload: async () => ({ data: {}, error: null }), getPublicUrl: () => ({ data: { publicUrl: '' } }) }; } }
  };
}
`;
}

function startServer(st) {
  const shimJs = buildShimScript();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close');
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'POST' && urlPath === '/__mock_rpc') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        try {
          const { fn, args } = JSON.parse(body || '{}');
          const data = await handleMockRPC(st, fn, args || {});
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data, error: null }));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: null, error: { message: err.message || String(err) } }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/__mock_rest') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const { table, op, filters, payload, singleMode } = JSON.parse(body || '{}');
          const arr = st.tables[table] || (st.tables[table] = []);
          const match = (row) => (filters || []).every(f => {
            if (f.op === 'eq' || f.op === 'is') return row[f.col] === f.val;
            if (f.op === 'neq') return row[f.col] !== f.val;
            if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col]);
            return true;
          });
          let out;
          if (op === 'select') {
            const rows = arr.filter(match);
            out = singleMode ? (rows[0] || null) : rows;
          } else if (op === 'insert') {
            const items = Array.isArray(payload) ? payload : [payload];
            const inserted = items.map(it => {
              const rec = { id: it.id || `gen-${table}-${arr.length + 1}-${Math.random().toString(36).slice(2, 6)}`, created_at: new Date().toISOString(), ...it };
              arr.push(rec);
              return rec;
            });
            out = singleMode ? inserted[0] : inserted;
          } else if (op === 'update') {
            const updated = [];
            for (const r of arr) {
              if (match(r)) { Object.assign(r, payload); updated.push(r); }
            }
            out = singleMode ? (updated[0] || null) : updated;
          } else if (op === 'delete') {
            st.directDeleteLog.push({ table, filters });
            const kept = [];
            const removed = [];
            for (const r of arr) { if (match(r)) removed.push(r); else kept.push(r); }
            st.tables[table] = kept;
            out = removed;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: out, error: null }));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: null, error: { message: err.message } }));
        }
      });
      return;
    }

    if (urlPath === '/__mock_supabase.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(shimJs);
      return;
    }

    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    let filePath = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404); res.end('Not found'); return;
    }
    const ext = path.extname(filePath);
    let content = fs.readFileSync(filePath);
    if (rel === 'js/app.js') {
      const txt = content.toString('utf8').replace(
        /from 'https:\/\/esm\.sh\/@supabase\/supabase-js@[^']+';/,
        `from '/__mock_supabase.js?t=${Date.now()}';`
      );
      content = Buffer.from(txt, 'utf8');
    }
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(content);
  });
  server.keepAliveTimeout = 0;
  return new Promise(resolve => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  console.log(`=== Campanella v8.9.10 — Testes E2E Chrome Headless (${REPRO_V899 ? 'REPRO v8.9.9' : 'VERIFICACAO v8.9.10'}) ===`);
  const st = createBackendState();
  const server = await startServer(st);
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const reproFailures = {};
  const pageErrors = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 860 });
    page.on('pageerror', err => { pageErrors.push(err.message); console.error('[PAGE ERROR]', err.message); });

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
    await page.waitForSelector('.shell', { timeout: 15000 });
    await sleep(400);

    const clickEl = async (sel) => {
      await page.waitForSelector(sel, { timeout: 10000 });
      await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) throw new Error('Selector not found: ' + s);
        el.scrollIntoView({ block: 'center' });
        el.click();
      }, sel);
    };

    // =========================================================================
    // 1) D98: Fechar negocio / Nao converteu DEVE fechar popup E gaveta (#modal)
    // =========================================================================
    console.log('1) Testando D98 (fechar gaveta apos Fechar negocio e Nao converteu)...');
    await clickEl('[data-page="leads"]');
    await page.waitForSelector('.crm-lead-card', { timeout: 10000 });
    await sleep(250);

    // Abre LEAD_WON -> clica Fechar negocio -> confirma popup
    await clickEl(`.crm-lead-card[data-id="${LEAD_WON}"]`);
    await clickEl('#modal[open] [data-action="crmWon"]');
    await clickEl('#crmArchivePopupForm button[type="submit"]');
    await sleep(450);

    const d98WonModalOpen = await page.evaluate(() => ({
      modalOpen: !!document.getElementById('modal')?.open,
      popupCount: document.querySelectorAll('#crmArchivePopupForm').length
    }));

    if (REPRO_V899) {
      reproFailures.D98_won = d98WonModalOpen.modalOpen;
      console.log('   [REPRO v8.9.9] D98 Fechar negocio -> gaveta ainda aberta:', d98WonModalOpen.modalOpen);
      if (d98WonModalOpen.modalOpen) await page.evaluate(() => document.getElementById('modal')?.close());
    } else {
      assert.equal(d98WonModalOpen.popupCount, 0, 'D98: popup deve fechar apos Fechar negocio');
      assert.equal(d98WonModalOpen.modalOpen, false, 'D98: gaveta (#modal) DEVE fechar apos Fechar negocio');
    }

    // Volta para aba Em andamento e testa Nao converteu com motivo
    await clickEl('[data-action="crmTab"][data-tab="open"]');
    await sleep(250);
    await clickEl(`.crm-lead-card[data-id="${LEAD_LOST}"]`);
    await clickEl('#modal[open] [data-action="crmLost"]');
    await page.waitForSelector('#crmArchivePopupForm select[name="reason"]', { timeout: 8000 });
    await page.evaluate(() => {
      const sel = document.querySelector('#crmArchivePopupForm select[name="reason"]');
      if (sel && sel.options.length > 1) {
        sel.value = sel.options[1].value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await clickEl('#crmArchivePopupForm button[type="submit"]');
    await sleep(450);

    const d98LostModalOpen = await page.evaluate(() => ({
      modalOpen: !!document.getElementById('modal')?.open,
      popupCount: document.querySelectorAll('#crmArchivePopupForm').length
    }));
    if (REPRO_V899) {
      reproFailures.D98_lost = d98LostModalOpen.modalOpen;
      console.log('   [REPRO v8.9.9] D98 Nao converteu -> gaveta ainda aberta:', d98LostModalOpen.modalOpen);
      if (d98LostModalOpen.modalOpen) await page.evaluate(() => document.getElementById('modal')?.close());
    } else {
      assert.equal(d98LostModalOpen.popupCount, 0, 'D98: popup deve fechar apos Nao converteu');
      assert.equal(d98LostModalOpen.modalOpen, false, 'D98: gaveta (#modal) DEVE fechar apos Nao converteu');
      // Regressao v8.9.9: abrir lead Fechado na aba Fechados nao mostra "Coluna: Novos Leads"
      await clickEl('[data-action="crmTab"][data-tab="won"]');
      await sleep(250);
      await clickEl(`[data-action="crmDetail"][data-id="${LEAD_WON}"]`);
      await page.waitForSelector('#modal[open] .crm-detail-meta', { timeout: 8000 });
      const wonMeta = await page.$eval('#modal .crm-detail-meta', el => el.textContent);
      assert.ok(!wonMeta.includes('Novos Leads') && !wonMeta.includes('Coluna:'), `D98 regressao: lead fechado nao pode exibir Coluna: ${wonMeta}`);
      await clickEl('#modal [data-action="crmCloseDrawer"]');
      await sleep(200);
      // Regressao v8.9.9: mover coluna da gaveta atualiza cabecalho
      await clickEl('[data-action="crmTab"][data-tab="open"]');
      await sleep(200);
      await clickEl(`.crm-lead-card[data-id="${LEAD_MOVE}"]`);
      await page.waitForSelector('#crmLeadColumnSelect', { timeout: 8000 });
      await page.select('#crmLeadColumnSelect', COL_CONT);
      await sleep(400);
      const movedMeta = await page.$eval('#modal .crm-detail-meta', el => el.textContent);
      assert.match(movedMeta, /Coluna:\s*Em Contato/, `D98 regressao: mover coluna deve atualizar cabecalho: ${movedMeta}`);
      await clickEl('#modal [data-action="crmCloseDrawer"]');
      await sleep(200);
      console.log('   OK: D98 passou (Fechar negocio e Nao converteu fecham popup+gaveta; regressoes v8.9.9 intactas)!');
    }

    // =========================================================================
    // 2) D102 + D104: Alterar horarios com cal_from_date = 2027-03-01 (sem data fim)
    // =========================================================================
    console.log('2) Testando D102 (Revisar alteracao > hoje+14d) e D104 (badge permanente vs temporaria + motivos)...');
    await clickEl('[data-page="directory"]');
    await clickEl(`[data-action="studentDetail"][data-id="${S_D102}"]`);
    await page.waitForSelector('[data-action="calEditStudentSlots"]', { timeout: 10000 });
    await sleep(300);

    await clickEl('[data-action="calEditStudentSlots"]');
    await page.waitForSelector('#calStudentSlotsForm', { timeout: 8000 });

    // Desmarca Seg 09:00, marca Qua 09:00, coloca cal_from_date = 2027-03-01, mantem cal_has_until_date DESMARCADO
    await page.evaluate((monId, wedId) => {
      const f = document.getElementById('calStudentSlotsForm');
      const cbMon = f.querySelector(`input[name="cal_student_slot"][value="${monId}"]`);
      const cbWed = f.querySelector(`input[name="cal_student_slot"][value="${wedId}"]`);
      if (cbMon && cbMon.checked) cbMon.click();
      if (cbWed && !cbWed.checked) cbWed.click();
      const fromInp = f.elements.cal_from_date;
      fromInp.value = '2027-03-01';
      fromInp.dispatchEvent(new Event('change', { bubbles: true }));
    }, SLOT_MON_09, SLOT_WED_09);
    await sleep(250);

    // Clica em "Revisar alteracao" (submit nativo via clique real do botao!)
    await clickEl('#calStudentSlotsForm button[type="submit"]');
    await sleep(500);

    const confirmState = await page.evaluate(() => {
      const allOpen = [...document.querySelectorAll('dialog[open]')].map(d => ({ id: d.id, cls: d.className, text: d.textContent.slice(0, 900) }));
      return { openCount: allOpen.length, dialogs: allOpen };
    });

    const confirmOpened = confirmState.dialogs.some(d => /Confirmar altera/i.test(d.text));
    if (REPRO_V899) {
      reproFailures.D102 = !confirmOpened;
      console.log('   [REPRO v8.9.9] D102 confirm abriu ao clicar Revisar alteracao:', confirmOpened);
      if (!confirmOpened) {
        await page.evaluate(() => {
          const f = document.getElementById('calStudentSlotsForm');
          if (f?.elements?.cal_until_date) f.elements.cal_until_date.disabled = true;
        });
        await clickEl('#calStudentSlotsForm button[type="submit"]');
        await sleep(500);
      }
    } else {
      assert.equal(confirmOpened, true, `D102: clicar em "Revisar alteração" com cal_from_date=2027-03-01 DEVE abrir confirmação! Dialogs: ${JSON.stringify(confirmState.dialogs)}`);
      const confirmDlg = confirmState.dialogs.find(d => /Confirmar altera/i.test(d.text));
      assert.match(confirmDlg.text, /Tiradentes/i, `D104 previa no modal: deve listar aula afetada por Tiradentes antes de confirmar: ${confirmDlg.text}`);
      assert.match(confirmDlg.text, /t[eé]rmino do contrato/i, `D104 previa no modal: deve listar aula que ultrapassa termino do contrato: ${confirmDlg.text}`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v8910_d102_d104_confirm_preview.png') });
    }

    // Confirma a alteracao permanente
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('dialog[open] button')];
      const ok = btns.find(b => /Confirmar altera/i.test(b.textContent));
      if (ok) ok.click();
    });
    await sleep(600);

    // Abre aba Calendario -> Lista no perfil do aluno para checar D104
    await clickEl('[data-action="calProfileMainTab"][data-tab="calendario"]');
    await sleep(300);
    await clickEl('[data-action="calProfileCalTab"][data-tab="list"]');
    await sleep(300);

    const d104Check = await page.evaluate(() => {
      const banner = document.querySelector('.cal-temp-schedule-banner')?.textContent || '';
      const tempBadges = [...document.querySelectorAll('.cal-temp-badge')].map(el => el.closest('.cal-lesson-row')?.textContent || '');
      const pendingBtn = document.querySelector('[data-action="calStudentLessonsTab"][data-tab="pending"]');
      return { banner, tempBadgeCount: tempBadges.length, hasPendingTab: !!pendingBtn };
    });

    if (REPRO_V899) {
      reproFailures.D104_inverted = d104Check.tempBadgeCount > 0 || Boolean(d104Check.banner);
      console.log('   [REPRO v8.9.9] D104 permanente exibiu badge/banner invertido:', d104Check);
    } else {
      assert.equal(d104Check.banner, '', `D104: mudanca definitiva NAO pode exibir banner Alteracao programada: ${d104Check.banner}`);
      assert.equal(d104Check.tempBadgeCount, 0, `D104: mudanca definitiva NAO pode rotular aulas antigas como Horario temporario (achou ${d104Check.tempBadgeCount})`);
      assert.equal(d104Check.hasPendingTab, true, 'D104: deve existir aba Para reagendar com as 2 aulas');
      await clickEl('[data-action="calStudentLessonsTab"][data-tab="pending"]');
      await sleep(250);
      const pendingPanelText = await page.$eval('[data-lessons-tab-panel="pending"]', el => el.textContent);
      assert.match(pendingPanelText, /Tiradentes/i, `D104: aba Para reagendar deve mostrar motivo Tiradentes visivel: ${pendingPanelText}`);
      assert.match(pendingPanelText, /t[eé]rmino do contrato/i, `D104: aba Para reagendar deve mostrar motivo termino do contrato visivel: ${pendingPanelText}`);
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v8910_d104_pending_reasons.png') });

      // Testa mudanca TEMPORARIA (com data de fim) -> deve exibir badge e banner SOMENTE nas aulas temporarias!
      await clickEl('[data-action="calEditStudentSlots"]');
      await page.waitForSelector('#calStudentSlotsForm', { timeout: 8000 });
      await page.evaluate((wedId, monId) => {
        const f = document.getElementById('calStudentSlotsForm');
        const cbWed = f.querySelector(`input[name="cal_student_slot"][value="${wedId}"]`);
        const cbMon = f.querySelector(`input[name="cal_student_slot"][value="${monId}"]`);
        if (cbWed && cbWed.checked) cbWed.click();
        if (cbMon && !cbMon.checked) cbMon.click();
        const fromInp = f.elements.cal_from_date;
        fromInp.value = '2027-03-01';
        fromInp.dispatchEvent(new Event('change', { bubbles: true }));
        const chk = f.elements.cal_has_until_date;
        chk.checked = true;
        chk.dispatchEvent(new Event('change', { bubbles: true }));
        const untilInp = f.elements.cal_until_date;
        untilInp.value = '2027-03-10';
        untilInp.dispatchEvent(new Event('change', { bubbles: true }));
      }, SLOT_WED_09, SLOT_MON_09);
      await sleep(250);
      await clickEl('#calStudentSlotsForm button[type="submit"]');
      await sleep(400);
      await page.evaluate(() => {
        const ok = [...document.querySelectorAll('dialog[open] button')].find(b => /Confirmar altera/i.test(b.textContent));
        if (ok) ok.click();
      });
      await sleep(600);
      await clickEl('[data-action="calProfileMainTab"][data-tab="calendario"]');
      await sleep(250);
      await clickEl('[data-action="calProfileCalTab"][data-tab="list"]');
      await sleep(250);
      const d104Temp = await page.evaluate(() => ({
        banner: document.querySelector('.cal-temp-schedule-banner')?.textContent || '',
        tempBadges: [...document.querySelectorAll('.cal-temp-badge')].map(el => el.closest('.cal-lesson-row')?.textContent || '')
      }));
      assert.match(d104Temp.banner, /Alteração programada:/i, 'D104 temp: mudanca temporaria DEVE exibir banner');
      assert.equal(d104Temp.tempBadges.length, 2, `D104 temp: deve rotular exatamente as 2 aulas de 01/03 a 10/03 (achou ${d104Temp.tempBadges.length})`);
      assert.ok(d104Temp.tempBadges.every(t => /01\/03\/2027|08\/03\/2027/.test(t)), 'D104 temp: badge apenas nas aulas dentro do periodo temporario');
      console.log('   OK: D102 e D104 passaram (definitiva sem badge/banner, temporaria com badge/banner, 2 aulas A reagendar explicadas)!');
    }

    // =========================================================================
    // 3) D106: Excluir contrato limpa "Horarios semanais atuais" no perfil
    // =========================================================================
    console.log('3) Testando D106 (excluir contrato limpa horario do perfil)...');
    await clickEl('[data-page="directory"]');
    await clickEl(`[data-action="studentDetail"][data-id="${S_D106}"]`);
    await clickEl('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await clickEl(`[data-action="removeEnrollment"][data-id="${C_D106}"]`);
    await sleep(300);
    await page.evaluate(() => {
      const ok = [...document.querySelectorAll('dialog[open] button')].find(b => b.textContent.trim() === 'Excluir');
      if (ok) ok.click();
    });
    await sleep(600);

    // Volta para aba Sobre do perfil do aluno D106
    await clickEl('[data-action="calProfileMainTab"][data-tab="sobre"]');
    await sleep(350);
    const d106Text = await page.$eval('.cal-profile-tab-panel', el => el.textContent);
    const stillHasSlot = /08:00/.test(d106Text);
    if (REPRO_V899) {
      reproFailures.D106 = stillHasSlot;
      console.log('   [REPRO v8.9.9] D106 perfil ainda mostra 08:00 apos excluir contrato:', stillHasSlot);
    } else {
      assert.equal(stillHasSlot, false, `D106: perfil NAO pode mais mostrar Seg 08:00 apos excluir contrato! Texto: ${d106Text}`);
      assert.match(d106Text, /Não há horário fixo associado/i, `D106: perfil deve indicar ausencia de horario fixo: ${d106Text}`);
      assert.equal(st.directDeleteLog.filter(x => x.table === 'contracts').length, 0, 'D106: nao pode usar fallback de delete direto em contracts');
      console.log('   OK: D106 passou no browser!');
    }

    // =========================================================================
    // 4) D103 + D46: Matricula nova (race condition + 10 alternancias + skipped_dates)
    //    e Recorrencia (ongoing + nova matricula) nunca sobrescreve end_date preenchida
    // =========================================================================
    console.log('4) Testando D103 (race condition + 10 alternancias) e D46 (Recorrencia)...');
    // Abre "Criar matricula" na aba Contratos do aluno S_D106 (agora sem contrato!)
    await clickEl('[data-action="calProfileMainTab"][data-tab="contratos"]');
    await clickEl(`[data-action="manualEnrollment"][data-id="${S_D106}"]`);
    await page.waitForSelector('#manualEnrollmentForm', { timeout: 10000 });
    await sleep(300);

    // Seleciona pacote Anual 40 1x, professor Ana, slot Seg 08:00
    await page.select('#manualPackage', PKG_ANU_40);
    await page.select('#manualEnrollmentForm select[name="teacher_id"]', T1);
    await sleep(300);
    await page.evaluate((slotId) => {
      const cb = document.querySelector(`#manualEnrollmentForm input[name="cal_slot"][value="${slotId}"]`);
      if (cb && !cb.checked) cb.click();
    }, SLOT_MON_08);
    await sleep(400);

    // Configura atraso fora de ordem no backend: 2027-01-18 demora 400ms, 2027-01-11 demora 30ms!
    st.previewDelays = { '2027-01-18': 400, '2027-01-11': 30 };

    // Dispara 2027-01-18 e logo 60ms depois troca de volta para 2027-01-11!
    // Sem sequenciamento, a resposta atrasada de 2027-01-18 vai sobrescrever o formulario que agora esta em 2027-01-11!
    await page.evaluate(() => {
      const f = document.getElementById('manualEnrollmentForm');
      f.elements.start_date.value = '2027-01-18';
      f.elements.start_date.dispatchEvent(new Event('input', { bubbles: true }));
      f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(60);
    await page.evaluate(() => {
      const f = document.getElementById('manualEnrollmentForm');
      f.elements.start_date.value = '2027-01-11';
      f.elements.start_date.dispatchEvent(new Event('input', { bubbles: true }));
      f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(600);

    const raceRes = await page.evaluate(() => {
      const f = document.getElementById('manualEnrollmentForm');
      return {
        start: f.elements.start_date.value,
        end: f.elements.end_date.value,
        text: f.querySelector('[data-cal-result]')?.textContent || ''
      };
    });
    const expected11 = (await handleMockRPC(st, 'calendar_preview', { p_start: '2027-01-11', p_count: 40, p_slots: [SLOT_MON_08], p_mode: 'package' })).end_date;
    const expected18 = (await handleMockRPC(st, 'calendar_preview', { p_start: '2027-01-18', p_count: 40, p_slots: [SLOT_MON_08], p_mode: 'package' })).end_date;
    const expected11BR = fmtBR(expected11);

    if (REPRO_V899) {
      reproFailures.D103_race = (raceRes.end !== expected11 || !raceRes.text.includes(expected11BR));
      console.log('   [REPRO v8.9.9] D103 race (esperado ' + expected11 + ', obtido ' + raceRes.end + '):', raceRes);
    } else {
      assert.equal(raceRes.end, expected11, `D103 race: resposta atrasada sobrescreveu end_date! Esperava ${expected11}, veio ${raceRes.end}`);
      assert.ok(raceRes.text.includes(expected11BR), `D103 race: texto deve coincidir com ${expected11BR}, veio: ${raceRes.text}`);
      assert.match(raceRes.text, /pulada\(s\)|Carnaval|Recesso/i, `D103 skipped_dates: deve informar datas puladas na previa: ${raceRes.text}`);

      // 10 alternancias rapidas 11/01 <-> 18/01
      st.previewDelays = { '2027-01-18': 80, '2027-01-11': 20 };
      const log10 = [];
      for (let k = 0; k < 10; k++) {
        const target = k % 2 === 0 ? '2027-01-11' : '2027-01-18';
        const exp = k % 2 === 0 ? expected11 : expected18;
        await page.evaluate((val) => {
          const f = document.getElementById('manualEnrollmentForm');
          f.elements.start_date.value = val;
          f.elements.start_date.dispatchEvent(new Event('input', { bubbles: true }));
          f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
        }, target);
        await sleep(160);
        const cur = await page.evaluate(() => {
          const f = document.getElementById('manualEnrollmentForm');
          return { start: f.elements.start_date.value, end: f.elements.end_date.value, text: f.querySelector('[data-cal-result]')?.textContent || '' };
        });
        assert.equal(cur.end, exp, `D103 repeticao #${k + 1} (${target}): end_date deveria ser ${exp}, veio ${cur.end}`);
        assert.ok(cur.text.includes(fmtBR(exp)), `D103 repeticao #${k + 1} (${target}): texto deveria conter ${fmtBR(exp)}, veio ${cur.text}`);
        log10.push(`${target} -> ${cur.end}`);
      }
      console.log('   D103 10 alternancias 100% consistentes:', log10.join(' | '));
      st.previewDelays = {};
    }

    // D46: Em MATRICULA NOVA com end_date preenchida (expected18), trocar para 'recurrence', mudar installments, mudar start_date, voltar para 'package' e voltar para 'recurrence'
    await page.evaluate(() => {
      const f = document.getElementById('manualEnrollmentForm');
      // Preenche end_date e garante que recurrenceManual nao estava forçado por fora
      f.elements.start_date.value = '2027-01-11';
      f.elements.end_date.value = '2027-11-30';
      delete f.elements.end_date.dataset.recurrenceManual;
      f.elements.enrollment_mode.value = 'recurrence';
      f.elements.enrollment_mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(250);
    const d46AfterMode = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);

    await page.evaluate(() => {
      const f = document.getElementById('manualEnrollmentForm');
      f.elements.installments.value = '3';
      f.elements.installments.dispatchEvent(new Event('input', { bubbles: true }));
      f.elements.start_date.value = '2027-02-01';
      f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(250);
    const d46AfterChanges = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);

    if (REPRO_V899) {
      reproFailures.D46_new_recurrence = (d46AfterMode !== '2027-11-30' || d46AfterChanges !== '2027-11-30');
      console.log('   [REPRO v8.9.9] D46 nova matricula recurrence sobrescreveu end_date:', { d46AfterMode, d46AfterChanges });
    } else {
      assert.equal(d46AfterMode, '2027-11-30', `D46 nova: trocar para recurrence sobrescreveu end_date preenchida! Veio ${d46AfterMode}`);
      assert.equal(d46AfterChanges, '2027-11-30', `D46 nova: mudar installments/start_date em recurrence sobrescreveu end_date! Veio ${d46AfterChanges}`);

      // Testa tambem que quando end_date esta VAZIO, trocar para recurrence sugere uma data!
      await page.evaluate(() => {
        const f = document.getElementById('manualEnrollmentForm');
        f.elements.enrollment_mode.value = 'package';
        f.elements.enrollment_mode.dispatchEvent(new Event('change', { bubbles: true }));
        f.elements.end_date.value = '';
        f.elements.start_date.value = '2027-01-11';
        f.elements.installments.value = '6';
        f.elements.enrollment_mode.value = 'recurrence';
        f.elements.enrollment_mode.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await sleep(250);
      const d46Suggested = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);
      assert.equal(d46Suggested, '2027-07-11', `D46: quando vazio, recurrence deve sugerir inicio + parcelas (2027-07-11), veio ${d46Suggested}`);

      // Testa tambem D46 em matricula EM ANDAMENTO
      await page.evaluate(() => {
        const f = document.getElementById('manualEnrollmentForm');
        const ongRadio = f.querySelector('input[name="enrollment_origin"][value="ongoing"]');
        if (ongRadio) { ongRadio.checked = true; ongRadio.dispatchEvent(new Event('change', { bubbles: true })); }
        f.elements.start_date.value = '2026-08-01';
        f.elements.end_date.value = '2027-10-31';
        delete f.elements.end_date.dataset.recurrenceManual;
        f.elements.enrollment_mode.value = 'recurrence';
        f.elements.enrollment_mode.dispatchEvent(new Event('change', { bubbles: true }));
        f.elements.installments.value = '4';
        f.elements.installments.dispatchEvent(new Event('input', { bubbles: true }));
        f.elements.start_date.value = '2026-09-01';
        f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await sleep(250);
      const d46Ongoing = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);
      assert.equal(d46Ongoing, '2027-10-31', `D46 ongoing: end_date preenchida NUNCA pode ser sobrescrita, veio ${d46Ongoing}`);
      console.log('   OK: D103 e D46 passaram!');
    }
    await page.evaluate(() => document.getElementById('modal')?.close());
    await sleep(200);

    // =========================================================================
    // 5) D96 VERIFICACAO: Importacao 120 leads (3 lotes) com reload no meio,
    //    beforeunload defaultPrevented (durante=true, apos=false), e falha no lote 2
    // =========================================================================
    console.log('5) Testando D96 (reload no meio de 120 leads + beforeunload + falha em lote)...');
    const csvLines = ['nome;whatsapp;origem;servico;status_original;referencia'];
    for (let i = 1; i <= 120; i++) {
      csvLines.push(`TESTE DEV Lead ${String(i).padStart(3, '0')};1199100${String(i).padStart(4, '0')};Instagram;Inglês;Em contato;D96-E2E-${String(i).padStart(3, '0')}`);
    }
    const tmpCsv = '/tmp/teste_dev_d96_120.csv';
    fs.writeFileSync(tmpCsv, csvLines.join('\n'), 'utf8');

    const startImport = async () => {
      await clickEl('[data-action="navigate"][data-page="leads"]');
      await page.waitForSelector('[data-action="crmImport"]', { timeout: 10000 });
      await clickEl('[data-action="crmImport"]');
      await page.waitForSelector('#crmImportForm input[type="file"]', { timeout: 8000 });
      const fileInput = await page.$('#crmImportForm input[type="file"]');
      await fileInput.uploadFile(tmpCsv);
      await clickEl('#crmImportForm button[type="submit"]');
      await page.waitForSelector('#crmImportConfirmBtn', { timeout: 8000 });
      await clickEl('#crmImportConfirmBtn');
    };

    // (a) Reload no meio da importacao (apos lote 1 = 50 salvos, antes do lote 3) + beforeunload check
    st.importDelayMs = 450;
    st.importFailOnChunk = 0;
    st.importCallCounter = 0;
    await startImport();
    await sleep(150); // durante lote 1
    const beforeUnloadDuring = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(beforeUnloadDuring, true, 'D96: beforeunload DEVE ter defaultPrevented=true durante importacao');

    // Espera lote 1 concluir (500ms) e recarrega a pagina ANTES do lote 2 terminar!
    await sleep(450);
    // Para evitar dialog nativo de beforeunload travando reload no Puppeteer, aceita dialog se aparecer
    const dlgHandler = async d => { try { await d.accept(); } catch (_) {} };
    page.on('dialog', dlgHandler);
    await page.reload({ waitUntil: 'networkidle2' });
    page.off('dialog', dlgHandler);
    await sleep(600);

    const isD96Lead = l => String(l.crm_origin_ref || '').startsWith('D96-E2E-');
    const isD96Act = a => a.kind === 'import';
    const afterReloadCount = st.tables.leads.filter(isD96Lead).length;
    const afterReloadActs = st.tables.crm_activities.filter(isD96Act).length;
    console.log(`   Apos reload no meio: ${afterReloadCount} leads salvos (lotes inteiros), ${afterReloadActs} atividades`);
    assert.ok(afterReloadCount === 50 || afterReloadCount === 100, `D96 reload: somente lotes inteiros (50 ou 100) podem estar salvos, obteve ${afterReloadCount}`);
    assert.equal(afterReloadActs, afterReloadCount, 'D96 reload: cada lead salvo deve ter sua atividade (0 leads parciais)');

    // (b) Reimporta o mesmo arquivo -> duplicatas ignoradas, restante importado, total = 120, beforeunload=false apos fim
    st.importDelayMs = 50;
    await startImport();
    await page.waitForFunction(() => !document.getElementById('modal')?.open, { timeout: 15000 });
    await sleep(300);

    const beforeUnloadAfter = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(beforeUnloadAfter, false, 'D96: beforeunload DEVE ter defaultPrevented=false apos termino');
    const finalLeads = st.tables.leads.filter(isD96Lead);
    const uniqueRefs = new Set(finalLeads.map(l => l.crm_origin_ref));
    assert.equal(finalLeads.length, 120, `D96 reimport: total final deve ser 120, veio ${finalLeads.length}`);
    assert.equal(uniqueRefs.size, 120, 'D96 reimport: 0 duplicatas');
    assert.equal(st.tables.crm_activities.filter(isD96Act).length, 120, 'D96 reimport: 120 atividades');

    // (c) Falha de RPC no lote 2 (de um novo conjunto limpo) -> lote 2 nao salvo, erro+resumo exibido, reimporta e completa 120
    st.tables.leads = st.tables.leads.filter(l => !isD96Lead(l));
    st.tables.crm_activities = st.tables.crm_activities.filter(a => !isD96Act(a));
    st.importDelayMs = 30;
    st.importFailOnChunk = 2;
    st.importCallCounter = 0;
    await startImport();
    await sleep(700);
    const afterFailCount = st.tables.leads.filter(isD96Lead).length;
    assert.equal(afterFailCount, 50, `D96 falha lote 2: apenas lote 1 (50) deve estar salvo, veio ${afterFailCount}`);
    const errFeedback = await page.evaluate(() => (document.querySelector('#toast')?.textContent || '') + ' ' + (document.querySelector('#crmImportProgressHost')?.textContent || ''));
    if (!REPRO_V899) {
      assert.match(errFeedback, /50|lote|import/i, `D96 falha lote 2: deve exibir erro e resumo do que ja foi importado: ${errFeedback}`);
    }
    // Reimporta sem falha -> completa os 120
    st.importFailOnChunk = 0;
    await page.evaluate(() => document.getElementById('modal')?.close());
    await startImport();
    await page.waitForFunction(() => !document.getElementById('modal')?.open, { timeout: 15000 });
    await sleep(300);
    assert.equal(st.tables.leads.filter(isD96Lead).length, 120, 'D96 apos falha: reimportacao completa os 120 leads');
    fs.unlinkSync(tmpCsv);
    console.log('   OK: D96 passou nos 4 cenarios (reload, reimportacao, beforeunload, falha no lote 2)!');

    assert.equal(pageErrors.length, 0, `Erros JS nao tratados na pagina: ${pageErrors.join(' | ')}`);

    if (REPRO_V899) {
      console.log('\n=== RESUMO REPRO v8.9.9 ===', JSON.stringify(reproFailures, null, 2));
      assert.equal(reproFailures.D98_won, true, 'Esperava reproduzir D98 (Fechar negocio) na v8.9.9');
      assert.equal(reproFailures.D98_lost, true, 'Esperava reproduzir D98 (Nao converteu) na v8.9.9');
      assert.equal(reproFailures.D102, true, 'Esperava reproduzir D102 na v8.9.9');
      assert.equal(reproFailures.D104_inverted, true, 'Esperava reproduzir D104 (badge/banner invertido) na v8.9.9');
      assert.equal(reproFailures.D106, true, 'Esperava reproduzir D106 na v8.9.9');
      assert.equal(reproFailures.D103_race, true, 'Esperava reproduzir D103 (race condition) na v8.9.9');
      assert.equal(reproFailures.D46_new_recurrence, true, 'Esperava reproduzir D46 (nova matricula recurrence) na v8.9.9');
      console.log('=== REPRO v8.9.9 CONFIRMADA PARA TODOS OS BUGS! ===');
    } else {
      console.log('\n=== SUCESSO: TODOS OS TESTES E2E v8.9.10 PASSARAM (0 erros de console)! ===');
    }
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch(err => {
  console.error('\nFALHA NOS TESTES E2E:', err);
  process.exit(1);
});
