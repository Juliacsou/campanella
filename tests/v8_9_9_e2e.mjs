// Testes E2E completos em Chrome headless para Campanella v8.9.9
// Cobre TODOS os 18 IDs no browser:
// D96, D95, D100, D97, D98, D99, D06, D73, D40, D46, N4, D71, D70, D91, D72, D18, D30, D101.
// ZERO chamadas ao banco de producao. Dados 100% sinteticos "TESTE DEV".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from '/tmp/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/3eb3e4ca-ff31-4806-b0d8-0b278dd64ba7';
const PORT = Number(process.env.TEST_PORT || 8099);

const SCHOOL_ID = '11111111-1111-4111-8111-111111111199';
const ADMIN_USER_ID = '22222222-2222-4222-8222-222222222299';
const T1 = '44444444-4444-4444-8444-444444444491';
const T2 = '44444444-4444-4444-8444-444444444492';
const S1 = '55555555-5555-4555-8555-555555555591';
const S2 = '55555555-5555-4555-8555-555555555592';
const S3 = '55555555-5555-4555-8555-555555555593';
const C1 = '66666666-6666-4666-8666-666666666691';
const C2 = '66666666-6666-4666-8666-666666666692';
const COL_INIT = 'c0000001-1111-4111-8111-111111111199';
const COL_CONT = 'c0000002-1111-4111-8111-111111111199';
const COL_PROP = 'c0000003-1111-4111-8111-111111111199';
const SLOT_MON = '77777777-7777-4777-8777-777777777791';
const SLOT_TUE = '77777777-7777-4777-8777-777777777792';
const SLOT_WED = '77777777-7777-4777-8777-777777777793';
const PKG_SEM = '88888888-8888-4888-8888-888888888891';
const PKG_ANU = '88888888-8888-4888-8888-888888888892';
const PKG_NODUR = '88888888-8888-4888-8888-888888888893';
const PKG_DUO = '88888888-8888-4888-8888-888888888894';
const LEAD_OPEN = '99999999-9999-4999-8999-999999999991';
const LEAD_CONV = '99999999-9999-4999-8999-999999999992';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function todayISO() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
}

function buildMockShim() {
  const todayStr = todayISO();
  const y = todayStr.slice(0, 4);
  const m = todayStr.slice(5, 7);
  const day = (d) => `${y}-${m}-${String(d).padStart(2, '0')}`;

  const initData = {
    schoolId: SCHOOL_ID,
    user: { id: ADMIN_USER_ID, email: 'admin-v899@example.invalid', user_metadata: { full_name: 'TESTE DEV Admin' } },
    teachers: [
      { id: T1, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Ana', email: 'ana@example.invalid', active: true },
      { id: T2, school_id: SCHOOL_ID, name: 'TESTE DEV Prof Bruno', email: 'bruno@example.invalid', active: true }
    ],
    slots: [
      { id: SLOT_MON, school_id: SCHOOL_ID, teacher_id: T1, weekday: 1, slot_date: null, time: '19:00', duration: 60, active: true },
      { id: SLOT_TUE, school_id: SCHOOL_ID, teacher_id: T1, weekday: 2, slot_date: null, time: '19:00', duration: 60, active: true },
      { id: SLOT_WED, school_id: SCHOOL_ID, teacher_id: T1, weekday: 3, slot_date: null, time: '19:00', duration: 60, active: true }
    ],
    packages: [
      { id: PKG_SEM, school_id: SCHOOL_ID, name: 'TESTE DEV Semestral 2x', kind: 'individual', duration_type: 'semestral', duration_months: 6, lessons_count: 48, weekly_frequency: 2, default_total: 2400, active: true, created_at: '2026-01-01T10:00:00Z' },
      { id: PKG_ANU, school_id: SCHOOL_ID, name: 'TESTE DEV Anual 2x', kind: 'individual', duration_type: 'anual', duration_months: 12, lessons_count: 96, weekly_frequency: 2, default_total: 4800, active: true, created_at: '2026-01-02T10:00:00Z' },
      { id: PKG_NODUR, school_id: SCHOOL_ID, name: 'TESTE DEV Livre Sem Duracao', kind: 'individual', duration_type: null, duration_months: null, lessons_count: 20, weekly_frequency: 1, default_total: 1000, active: true, created_at: '2026-01-03T10:00:00Z' },
      { id: PKG_DUO, school_id: SCHOOL_ID, name: 'TESTE DEV Dupla Semestral 1x', kind: 'dupla', duration_type: 'semestral', duration_months: 6, lessons_count: 24, weekly_frequency: 1, default_total: 3000, active: true, created_at: '2026-01-04T10:00:00Z' }
    ],
    columns: [
      { id: COL_INIT, school_id: SCHOOL_ID, name: 'Novos Leads', position: 1, auto_trigger: 'lead_created', created_at: '2026-01-01T00:00:00Z' },
      { id: COL_CONT, school_id: SCHOOL_ID, name: 'Em Contato', position: 2, auto_trigger: 'first_contact', created_at: '2026-01-02T00:00:00Z' },
      { id: COL_PROP, school_id: SCHOOL_ID, name: 'Proposta Enviada', position: 3, auto_trigger: null, created_at: '2026-01-03T00:00:00Z' }
    ],
    leads: [
      { id: LEAD_OPEN, school_id: SCHOOL_ID, name: 'TESTE DEV Lead Aberto', phone: '11988887777', crm_source: 'Instagram', crm_service: 'Inglês', crm_column_id: COL_INIT, crm_outcome: 'open', status: 'novo', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' },
      { id: LEAD_CONV, school_id: SCHOOL_ID, name: 'TESTE DEV Lead Convertido', phone: '11977776666', crm_source: 'Site', crm_service: 'Inglês', crm_column_id: null, crm_outcome: 'won', status: 'convertido', created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z' }
    ],
    interviews: [
      { id: 'iv-open-1', school_id: SCHOOL_ID, lead_id: LEAD_OPEN, teacher_id: T1, course: 'Inglês', created_at: '2026-12-01T12:00:00Z' }
    ],
    students: [
      { id: S1, school_id: SCHOOL_ID, lead_id: LEAD_CONV, full_name: 'TESTE DEV Aluno Alfa', email: 'alfa@example.invalid', phone: '11911110001', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_MON], created_at: '2026-11-01T10:00:00Z' },
      { id: S2, school_id: SCHOOL_ID, lead_id: null, full_name: 'TESTE DEV Aluno Beta', email: 'beta@example.invalid', phone: '11911110002', calendar_teacher_id: T1, calendar_slot_ids: [SLOT_TUE], created_at: '2026-11-02T10:00:00Z' },
      { id: S3, school_id: SCHOOL_ID, lead_id: null, full_name: 'TESTE DEV Aluno Gama', email: 'gama@example.invalid', phone: '11911110003', calendar_teacher_id: T2, calendar_slot_ids: [SLOT_WED], created_at: '2026-11-03T10:00:00Z' }
    ],
    contracts: [
      {
        id: C1, school_id: SCHOOL_ID, lead_id: LEAD_CONV, student_id: S1, kind: 'individual', status: 'signed', enrollment_origin: 'new',
        terms: {
          teacher_id: T1, teacher_name: 'TESTE DEV Prof Ana', course: 'Inglês', package_id: PKG_SEM, package_name: 'TESTE DEV Semestral 2x',
          enrollment_mode: 'package', start_date: '2026-11-01', end_date: '2027-06-30', lessons_count: 24, weekly_frequency: 1,
          total_amount: 2400, installments: 6, installment_amount: 400,
          calendar_v6: { slot_ids: [SLOT_MON], calculated_end: '2027-06-30' }
        },
        created_at: '2026-11-01T10:00:00Z'
      }
    ],
    // 5 status distintos lado a lado no mesmo mes para D91!
    lessons: [
      { id: 'l-d91-sched', contract_id: C1, student_id: S1, student_name: 'TESTE DEV Agendada', teacher_id: T1, date: day(10), original_date: day(10), time: '09:00', original_time: '09:00', duration: 60, lesson_number: 1, total: 24, status: 'scheduled', origin: 'regular', has_report: false },
      { id: 'l-d91-comp', contract_id: C1, student_id: S1, student_name: 'TESTE DEV Realizada', teacher_id: T1, date: day(11), original_date: day(11), time: '10:00', original_time: '10:00', duration: 60, lesson_number: 2, total: 24, status: 'completed', origin: 'regular', has_report: true },
      { id: 'l-d91-abs', contract_id: C1, student_id: S1, student_name: 'TESTE DEV Falta', teacher_id: T1, date: day(12), original_date: day(12), time: '11:00', original_time: '11:00', duration: 60, lesson_number: 3, total: 24, status: 'absent_consumed', origin: 'regular', has_report: false },
      { id: 'l-d91-pend', contract_id: C1, student_id: S1, student_name: 'TESTE DEV A Reagendar', teacher_id: T1, date: day(13), original_date: day(13), time: '14:00', original_time: '14:00', duration: 60, lesson_number: 4, total: 24, status: 'needs_reschedule', origin: 'regular', has_report: false },
      { id: 'l-d91-make', contract_id: C1, student_id: S1, student_name: 'TESTE DEV Reposicao', teacher_id: T1, date: day(14), original_date: day(14), time: '15:00', original_time: '15:00', duration: 60, lesson_number: 5, total: 24, status: 'scheduled', origin: 'makeup', has_report: false }
    ]
  };

  return `
const STATE = ${JSON.stringify(initData)};
STATE.crm_followups = [];
STATE.crm_activities = [];
STATE.crm_appointments = [];
STATE.crm_tags = [];
STATE.interview_invites = [];
STATE.school_settings = [{ id: 'set-1', school_id: STATE.schoolId, overflow_policy: 'expire', overflow_makeup_days: 30 }];
STATE.contract_types = [];
STATE.external_signatures = [];
STATE.profiles = [{ id: STATE.user.id, email: STATE.user.email, full_name: STATE.user.user_metadata.full_name }];

// Controles injetaveis pelos testes
window.__MOCK = {
  STATE,
  rpcLog: [],
  importDelayMs: 0,
  leadSaveDelayMs: 0,
  failNextLeadSave: false,
  studentProfileDelays: {},
  failStudentProfile: false,
  addendumPendingCount: 0,
  idSeq: 1
};

const normStr = s => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/\\s+/g, ' ').trim();
const digitsOnly = s => String(s || '').replace(/[^0-9]/g, '');

function tableStore(name) {
  const map = {
    leads: STATE.leads,
    students: STATE.students,
    contracts: STATE.contracts,
    teachers: STATE.teachers,
    packages: STATE.packages,
    interviews: STATE.interviews,
    interview_invites: STATE.interview_invites,
    crm_pipeline_columns: STATE.columns,
    crm_followups: STATE.crm_followups,
    crm_activities: STATE.crm_activities,
    crm_appointments: STATE.crm_appointments,
    crm_tags: STATE.crm_tags,
    school_settings: STATE.school_settings,
    contract_types: STATE.contract_types,
    external_signatures: STATE.external_signatures,
    profiles: STATE.profiles
  };
  return map[name] || [];
}

function makeQuery(table) {
  let op = 'select';
  let payload = null;
  let filters = [];
  let isSingle = false;
  let isMaybeSingle = false;
  const run = async () => {
    if (table === 'platform_admins') return { data: isSingle || isMaybeSingle ? null : [], error: null };
    if (table === 'schools') {
      const rows = [{ id: STATE.schoolId, name: 'TESTE DEV Escola v899', admin_user_id: STATE.user.id, deletion_requested_at: null }];
      return { data: isSingle || isMaybeSingle ? rows[0] : rows, error: null };
    }
    if (table === 'school_members') {
      const rows = [{ school_id: STATE.schoolId, user_id: STATE.user.id, role: 'admin', created_at: '2026-01-01T00:00:00Z' }];
      return { data: isSingle || isMaybeSingle ? rows[0] : rows, error: null };
    }
    if (table === 'school_licenses') {
      const rows = [{ id: 'lic-1', school_id: STATE.schoolId, plan: 'profissional', suspended_at: null, expires_on: '2099-12-31' }];
      return { data: isSingle || isMaybeSingle ? rows[0] : rows, error: null };
    }

    const store = tableStore(table);
    const matchRow = (row) => filters.every(f => {
      if (f.type === 'eq') return row[f.col] === f.val;
      if (f.type === 'in') return f.val.includes(row[f.col]);
      if (f.type === 'is') return row[f.col] === f.val;
      return true;
    });

    if (op === 'insert') {
      if (table === 'leads' && window.__MOCK.leadSaveDelayMs) await new Promise(r => setTimeout(r, window.__MOCK.leadSaveDelayMs));
      const items = Array.isArray(payload) ? payload : [payload];
      const inserted = items.map(it => {
        const rec = { id: it.id || ('mock-' + table + '-' + (window.__MOCK.idSeq++)), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...it };
        store.unshift(rec);
        return rec;
      });
      return { data: isSingle || isMaybeSingle ? inserted[0] : inserted, error: null };
    }
    if (op === 'update') {
      if (table === 'leads' && window.__MOCK.leadSaveDelayMs) await new Promise(r => setTimeout(r, window.__MOCK.leadSaveDelayMs));
      if (table === 'leads' && window.__MOCK.failNextLeadSave) {
        window.__MOCK.failNextLeadSave = false;
        return { data: null, error: { message: 'Falha de rede simulada ao mover lead' } };
      }
      const updated = [];
      for (let i = 0; i < store.length; i++) {
        if (matchRow(store[i])) {
          store[i] = { ...store[i], ...payload, updated_at: new Date().toISOString() };
          updated.push(store[i]);
        }
      }
      return { data: isSingle || isMaybeSingle ? (updated[0] || null) : updated, error: null };
    }
    if (op === 'delete') {
      for (let i = store.length - 1; i >= 0; i--) {
        if (matchRow(store[i])) store.splice(i, 1);
      }
      return { data: null, error: null };
    }

    const res = store.filter(matchRow);
    return { data: isSingle || isMaybeSingle ? (res[0] || null) : res, error: null };
  };

  const q = {
    select() { return q; },
    insert(p) { op = 'insert'; payload = p; return q; },
    update(p) { op = 'update'; payload = p; return q; },
    delete() { op = 'delete'; return q; },
    eq(col, val) { filters.push({ type: 'eq', col, val }); return q; },
    in(col, val) { filters.push({ type: 'in', col, val }); return q; },
    is(col, val) { filters.push({ type: 'is', col, val }); return q; },
    order() { return q; },
    range() { return q; },
    limit() { return q; },
    single() { isSingle = true; return q; },
    maybeSingle() { isMaybeSingle = true; return q; },
    then(resolve, reject) { return run().then(resolve, reject); }
  };
  return q;
}

function parseDateSafe(raw) {
  const s = String(raw || '').trim();
  if (!s) return { valid: true, iso: null };
  let y, m, d;
  if (/^\\d{4}-\\d{2}-\\d{2}$/.test(s)) { [y, m, d] = s.split('-').map(Number); }
  else if (/^\\d{2}\\/\\d{2}\\/\\d{4}$/.test(s)) { [d, m, y] = s.split('/').map(Number); }
  else return { valid: false, iso: null };
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return { valid: false, iso: null };
  return { valid: true, iso: dt.toISOString().slice(0, 10) };
}

export function createClient() {
  return {
    auth: {
      async getSession() { return { data: { session: { user: STATE.user } }, error: null }; },
      async getUser() { return { data: { user: STATE.user }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; }
    },
    from(table) { return makeQuery(table); },
    async rpc(fn, args = {}) {
      window.__MOCK.rpcLog.push({ fn, args });
      if (fn === 'has_active_school_license') return { data: true, error: null };
      if (fn === 'crm_sync_pipeline') return { data: null, error: null };
      if (fn === 'school_admin_list') return { data: { school_id: STATE.schoolId, admins: [{ user_id: STATE.user.id, full_name: STATE.user.user_metadata.full_name, email: STATE.user.email, is_super: true }] }, error: null };
      if (fn === 'calendar_my_access') return { data: [], error: null };
      if (fn === 'calendar_weekly_roster') return { data: [], error: null };
      if (fn === 'calendar_list_student_pauses') return { data: [], error: null };
      if (fn === 'calendar_overview') {
        return { data: { teachers: STATE.teachers, slots: STATE.slots, blocks: [], lessons: STATE.lessons, interviews: [], students: STATE.students.map(s => ({ student_id: s.id, student_name: s.full_name, contract_id: STATE.contracts[0].id })), teacher_access: [] }, error: null };
      }
      if (fn === 'calendar_year_summary') {
        return { data: { year: args.p_year || 2026, months: [] }, error: null };
      }
      if (fn === 'calendar_student_profile') {
        const delay = window.__MOCK.studentProfileDelays[args.p_student] || 0;
        if (delay) await new Promise(r => setTimeout(r, delay));
        if (window.__MOCK.failStudentProfile) {
          return { data: null, error: { message: 'Sem conexão com o servidor (teste offline D72)' } };
        }
        const st = STATE.students.find(s => s.id === args.p_student);
        if (!st) return { data: null, error: { message: 'Aluno não encontrado' } };
        const stSlots = STATE.slots.filter(sl => (st.calendar_slot_ids || []).includes(sl.id));
        return {
          data: {
            id: st.id, name: st.full_name, email: st.email, phone: st.phone,
            teacher_id: st.calendar_teacher_id || STATE.teachers[0].id,
            slot_ids: st.calendar_slot_ids || [STATE.slots[0].id],
            current_slots: stSlots,
            contracts: [{
              id: STATE.contracts[0].id, status: 'signed', teacher_id: st.calendar_teacher_id || STATE.teachers[0].id, teacher_name: 'TESTE DEV Prof Ana',
              course: 'Inglês', package: 'TESTE DEV Semestral 2x', start: '2026-11-01', contract_end: '2027-06-30',
              total: 24, slots: stSlots,
              lessons: STATE.lessons.filter(l => l.student_id === st.id).map(l => ({ ...l, number: l.lesson_number }))
            }]
          },
          error: null
        };
      }
      if (fn === 'student_reports_list') return { data: [], error: null };
      if (fn === 'crm_import_leads') {
        if (window.__MOCK.importDelayMs) await new Promise(r => setTimeout(r, window.__MOCK.importDelayMs));
        const rows = Array.isArray(args.p_rows) ? args.p_rows : [];
        let imported = 0, duplicates = 0;
        const failed = [], warnings = [];
        for (const r of rows) {
          const name = String(r.name || '').trim();
          if (!name) { failed.push({ linha: r.linha, erro: 'Nome obrigatório' }); continue; }
          const ref = r.crm_origin_ref || null;
          const pd = digitsOnly(r.phone);
          const isDup = STATE.leads.some(l => (ref && l.crm_origin_ref === ref) || (pd && normStr(l.name) === normStr(name) && digitsOnly(l.phone) === pd));
          if (isDup) { duplicates++; continue; }
          const outcome = ['open', 'won', 'lost'].includes(r.crm_outcome) ? r.crm_outcome : 'open';
          const leadId = 'mock-lead-' + (window.__MOCK.idSeq++);
          const retParsed = parseDateSafe(r.retorno_data);
          if (r.retorno_data && !retParsed.valid) warnings.push({ linha: r.linha, erro: 'retorno ignorado: data inválida' });
          STATE.leads.unshift({
            id: leadId, school_id: STATE.schoolId, name, phone: r.phone || null, guardian_name: r.guardian_name || null,
            crm_source: r.crm_source || null, crm_service: r.crm_service || 'Aulas de inglês', crm_region: r.crm_region || null,
            crm_first_contact_on: parseDateSafe(r.crm_first_contact_on).iso, crm_last_contact_on: parseDateSafe(r.crm_last_contact_on).iso,
            crm_column_id: outcome === 'open' ? (r.crm_column_id || STATE.columns[0]?.id || null) : null,
            crm_outcome: outcome, crm_archived_at: outcome === 'open' ? null : new Date().toISOString(),
            crm_loss_reason: outcome === 'lost' ? (r.crm_loss_reason || 'Não é nosso perfil') : null,
            crm_origin_ref: ref, status: 'novo', created_at: new Date().toISOString(), updated_at: new Date().toISOString()
          });
          if (retParsed.valid && retParsed.iso) {
            const done = ['SIM', 'S', 'TRUE', '1', 'YES'].includes(String(r.retorno_feito || '').trim().toUpperCase());
            STATE.crm_followups.push({
              id: 'mock-fu-' + (window.__MOCK.idSeq++), school_id: STATE.schoolId, lead_id: leadId,
              due_on: retParsed.iso, channel: 'WhatsApp', note: 'Retorno importado da planilha',
              state: done ? 'done' : 'pending', done_on: done ? retParsed.iso : null
            });
          }
          imported++;
        }
        return { data: { imported, duplicates, failed, warnings }, error: null };
      }
      if (fn === 'crm_delete_lead') {
        const l = STATE.leads.find(x => x.id === args.p_lead);
        if (!l) return { data: null, error: { message: 'Lead nao encontrado nesta escola' } };
        if (l.status === 'convertido' || STATE.students.some(s => s.lead_id === l.id) || STATE.contracts.some(c => c.lead_id === l.id)) {
          return { data: null, error: { message: 'Este lead já virou aluno/matrícula e não pode ser excluído. Para tirá-lo do quadro, use Não convertido ou Fechado.' } };
        }
        STATE.leads = STATE.leads.filter(x => x.id !== l.id);
        STATE.interviews = STATE.interviews.filter(x => x.lead_id !== l.id);
        return { data: { deleted: true, lead_id: l.id, deleted_interviews: 1, deleted_invites: 0 }, error: null };
      }
      if (fn === 'calendar_preview') {
        const start = args.p_start || '${todayStr}';
        const slots = (args.p_slots || []).map(sid => STATE.slots.find(s => s.id === sid)).filter(Boolean);
        const mode = args.p_mode || 'package';
        const count = Number(args.p_count || 12);
        const lessons = [];
        let d = new Date(start + 'T12:00:00Z');
        const endLim = args.p_end_date ? new Date(args.p_end_date + 'T12:00:00Z') : null;
        for (let step = 0; step < 365; step++) {
          if (mode === 'ongoing' && endLim && d > endLim) break;
          if (mode === 'recurrence' && endLim && d > endLim) break;
          for (const sl of slots) {
            if (d.getUTCDay() === sl.weekday) {
              lessons.push({ date: d.toISOString().slice(0, 10), time: sl.time, duration: sl.duration, slot_id: sl.id });
              if (mode !== 'recurrence' && lessons.length >= count) break;
            }
          }
          if (mode !== 'recurrence' && lessons.length >= count) break;
          d.setUTCDate(d.getUTCDate() + 1);
        }
        const lastDate = lessons.length ? lessons[lessons.length - 1].date : (args.p_end_date || start);
        const overflow = mode === 'ongoing' ? Math.max(0, count - lessons.length) : 0;
        return { data: { lessons, end_date: lastDate, last_date_in_contract: lastDate, total: lessons.length, fit_count: lessons.length, overflow_count: overflow, skipped_dates: [] }, error: null };
      }
      if (fn === 'calendar_update_student_schedule') {
        return { data: { updated: 5, pending: 1, teacher_changed: false, temporary: Boolean(args.p_until_date), from_date: args.p_from_date || null, until_date: args.p_until_date || null }, error: null };
      }
      if (fn === 'close_prior_student_contracts') {
        return { data: { closed: 1 }, error: null };
      }
      if (fn === 'apply_contract_addendum') {
        const c = STATE.contracts.find(x => x.id === args.p_contract_id);
        const pending = window.__MOCK.addendumPendingCount || 0;
        const keptEnd = args.p_data?.change_end_date ? args.p_data.end_date : (c?.terms?.end_date || args.p_data?.end_date);
        if (c) c.terms = { ...c.terms, end_date: keptEnd };
        return { data: { id: 'add-1', end_date: keptEnd, pending_reschedule_count: pending }, error: null };
      }
      return { data: null, error: null };
    }
  };
}
`;
}

const server = http.createServer((req, res) => {
  res.setHeader('Connection', 'close');
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/__mock_supabase.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(buildMockShim());
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = path.join(ROOT_DIR, rel);
  if (!full.startsWith(ROOT_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  const ext = path.extname(full);
  let content = fs.readFileSync(full);
  if (rel === 'js/app.js') {
    content = Buffer.from(content.toString('utf8').replace(
      /from 'https:\/\/esm\.sh\/@supabase\/supabase-js@[^']+';/,
      `from '/__mock_supabase.js?t=${Date.now()}';`
    ));
  }
  res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(content);
});
server.keepAliveTimeout = 0;

async function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
});

const consoleErrors = [];
const pageErrors = [];

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 820 });
  page.on('console', m => { if (m.type() === 'error') { consoleErrors.push(m.text()); console.error('[CONSOLE ERROR]', m.text()); } });
  page.on('pageerror', e => { pageErrors.push(e.message); console.error('[PAGE ERROR]', e.message); });
  // Auto-aceitar dialogs nativos se houver
  page.on('dialog', d => d.accept());

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
  await page.waitForSelector('.shell', { timeout: 15000 });
  // Garantir que campanellaConfirm auto-confirma nos testes quando configurado
  await page.evaluate(() => {
    window.__confirmMessages = [];
    const origConfirm = window.campanellaConfirm;
    window.campanellaConfirm = async (msg, title, btn) => {
      window.__confirmMessages.push({ msg, title, btn });
      return true;
    };
    window.__origConfirm = origConfirm;
  });

  // =========================================================================
  // 1) D96 + D95 + D100 + D98: Importacao CSV 70 linhas (2 chunks) + progresso + beforeunload + retorno + won/lost
  // =========================================================================
  console.log('1) Testando D96 + D95 + D100 + D98 (Importacao CSV CRM)...');
  await page.click('[data-action="navigate"][data-page="leads"]');
  await page.waitForSelector('.crm-board');
  await page.click('[data-action="crmImport"]');
  await page.waitForSelector('#crmImportForm');

  // Construir CSV com 70 linhas (inclui pendente 15/12/2026, feito 10/12/2026, invalido 31/02/2026, Fechado e Nao e nosso perfil)
  const csvLines = ['referencia;nome;whatsapp;origem;servico;status_original;primeiro_contato;ultimo_contato;retorno_data;retorno_feito;observacoes;motivo_nao_fechamento'];
  for (let i = 1; i <= 70; i++) {
    const statusOrig = i === 69 ? 'Fechado' : i === 70 ? 'Não é nosso perfil' : 'Em andamento';
    const retDate = i === 1 ? '15/12/2026' : i === 2 ? '10/12/2026' : i === 3 ? '31/02/2026' : '';
    const retDone = i === 1 ? 'NÃO' : i === 2 ? 'SIM' : '';
    csvLines.push(`CSV70_${i};TESTE DEV CSV ${String(i).padStart(2, '0')};(11) 98${String(i).padStart(3, '0')}-00${String(i).padStart(2, '0')};Instagram;Inglês;${statusOrig};01/12/2026;05/12/2026;${retDate};${retDone};Obs ${i};-`);
  }
  const tmpCsv = '/tmp/teste_dev_leads_70.csv';
  fs.writeFileSync(tmpCsv, csvLines.join('\n'), 'utf8');

  const fileInput = await page.$('#crmImportForm input[type="file"]');
  await fileInput.uploadFile(tmpCsv);
  await page.click('#crmImportForm button[type="submit"]');
  await page.waitForSelector('#crmImportConfirmBtn');

  // Ativar atraso de 220ms por chunk + monitorar beforeunload
  await page.evaluate(() => {
    window.__MOCK.importDelayMs = 220;
    window.__beforeUnloadAdded = 0;
    window.__beforeUnloadRemoved = 0;
    const origAdd = window.addEventListener.bind(window);
    const origRem = window.removeEventListener.bind(window);
    window.addEventListener = (type, fn, opts) => { if (type === 'beforeunload') window.__beforeUnloadAdded++; return origAdd(type, fn, opts); };
    window.removeEventListener = (type, fn, opts) => { if (type === 'beforeunload') window.__beforeUnloadRemoved++; return origRem(type, fn, opts); };
  });

  await page.click('#crmImportConfirmBtn');
  await page.waitForSelector('.crm-import-progress', { timeout: 5000 });
  const progressDuring = await page.evaluate(() => ({
    label: document.getElementById('crmImportProgressLabel')?.textContent || '',
    warn: document.querySelector('.crm-import-progress-warn')?.textContent || '',
    confirmDisabled: document.getElementById('crmImportConfirmBtn')?.disabled,
    cancelDisabled: document.getElementById('crmImportCancelBtn')?.disabled
  }));
  assert.match(progressDuring.label, /Importando \d+ de 70/, `Progresso invalido: ${progressDuring.label}`);
  assert.match(progressDuring.warn, /Não feche nem recarregue/i);
  assert.equal(progressDuring.confirmDisabled, true);
  assert.equal(progressDuring.cancelDisabled, true);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v899_d95_import_progress.png') });

  // Esperar concluir importacao (vai abrir modal de resumo porque linha 3 tem data de retorno invalida!)
  await page.waitForSelector('.crm-import-errors', { timeout: 10000 });
  const importSummary = await page.evaluate(() => ({
    errorsText: document.querySelector('.crm-import-errors')?.textContent || '',
    added: window.__beforeUnloadAdded,
    removed: window.__beforeUnloadRemoved,
    rpcCalls: window.__MOCK.rpcLog.filter(x => x.fn === 'crm_import_leads').length
  }));
  assert.match(importSummary.errorsText, /retorno ignorado: data inválida/i);
  assert.equal(importSummary.rpcCalls, 2, '70 linhas em chunks de 50 deve chamar crm_import_leads 2 vezes');
  assert.ok(importSummary.added >= 1 && importSummary.removed >= 1, 'beforeunload deve ser adicionado e removido no finally');
  await page.click('[data-action="crmCancel"]');
  await wait(150);

  // D100: verificar badge no cartao do lead 01 ("Retorno: 15/12/2026") e na gaveta ("Próximo retorno: 15/12/2026")
  const d100CardOk = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.crm-lead-card')];
    const c1 = cards.find(c => c.textContent.includes('TESTE DEV CSV 01'));
    return c1?.querySelector('.crm-card-followup')?.textContent || '';
  });
  assert.match(d100CardOk, /Retorno: 15\/12\/2026/, `Badge D100 no cartao nao encontrado: ${d100CardOk}`);

  await page.evaluate(() => {
    const c1 = [...document.querySelectorAll('.crm-lead-card')].find(c => c.textContent.includes('TESTE DEV CSV 01'));
    c1.click();
  });
  await page.waitForSelector('.crm-detail');
  const d100DrawerMeta = await page.$eval('.crm-detail-meta', el => el.textContent);
  assert.match(d100DrawerMeta, /Próximo retorno: 15\/12\/2026/);
  await page.click('[data-action="crmCloseDrawer"]');
  await wait(100);

  // D98: abrir lead importado como Fechado (CSV 69) e Nao convertido (CSV 70) -> NAO mostrar "Coluna: Novos Leads"
  await page.click('[data-action="crmTab"][data-tab="won"]');
  await wait(100);
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.crm-table tbody tr')].find(tr => tr.textContent.includes('TESTE DEV CSV 69'));
    row.querySelector('[data-action="crmDetail"]').click();
  });
  await page.waitForSelector('.crm-detail');
  const wonMeta = await page.$eval('.crm-detail-meta', el => el.textContent);
  assert.ok(!wonMeta.includes('Novos Leads'), `D98: Fechado nao pode mostrar Novos Leads: ${wonMeta}`);
  assert.ok(!wonMeta.includes('Coluna:'), `D98: Fechado nao pode mostrar pilula Coluna: ${wonMeta}`);
  await page.click('[data-action="crmCloseDrawer"]');

  await page.click('[data-action="crmTab"][data-tab="lost"]');
  await wait(100);
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.crm-table tbody tr')].find(tr => tr.textContent.includes('TESTE DEV CSV 70'));
    row.querySelector('[data-action="crmDetail"]').click();
  });
  await page.waitForSelector('.crm-detail');
  const lostMeta = await page.$eval('.crm-detail-meta', el => el.textContent);
  assert.ok(!lostMeta.includes('Novos Leads'), `D98: Nao convertido nao pode mostrar Novos Leads: ${lostMeta}`);
  await page.click('[data-action="crmCloseDrawer"]');
  await page.click('[data-action="crmTab"][data-tab="open"]');
  await wait(100);
  console.log('   OK: D96, D95, D100 e D98 verificados no browser!');

  // =========================================================================
  // 2) D97 + D98 + D99: Mover coluna da gaveta, 5 cliques rapidos (busy toast), rollback offline
  // =========================================================================
  console.log('2) Testando D97 + D98 + D99 (atualizacao imediata, busy lock e rollback)...');
  await page.evaluate((id) => {
    document.querySelector(`.crm-lead-card[data-id="${id}"]`).click();
  }, LEAD_OPEN);
  await page.waitForSelector('#crmLeadColumnSelect');

  // Mover de Novos Leads -> Em Contato pela gaveta
  await page.select('#crmLeadColumnSelect', COL_CONT);
  await wait(250);
  const afterDrawerMove = await page.evaluate((colCont) => ({
    meta: document.querySelector('.crm-detail-meta')?.textContent || '',
    boardColCount: document.querySelector(`.crm-board-col[data-column-id="${colCont}"] .crm-board-col-title b`)?.textContent || '0'
  }), COL_CONT);
  assert.match(afterDrawerMove.meta, /Coluna: Em Contato/, `D98: gaveta nao redesenhou nova coluna: ${afterDrawerMove.meta}`);
  assert.equal(Number(afterDrawerMove.boardColCount), 1, 'D97: contagem da coluna no quadro deve atualizar imediatamente sem F5');

  // D99: simular operacao lenta + tentar segunda acao simultanea -> toast busy + select desabilitado
  await page.evaluate(() => { window.__MOCK.leadSaveDelayMs = 250; });
  await page.evaluate((colProp) => {
    const sel = document.getElementById('crmLeadColumnSelect');
    sel.value = colProp;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, COL_PROP);
  await wait(40);
  const busyCheck = await page.evaluate(() => {
    const disabledWhileBusy = document.getElementById('crmLeadColumnSelect')?.disabled;
    // Disparar clique em outra acao CRM enquanto ocupado
    document.querySelector('[data-action="crmEdit"]')?.click();
    return { disabledWhileBusy, toastText: document.getElementById('toast')?.textContent || '' };
  });
  assert.equal(busyCheck.disabledWhileBusy, true, 'D99: select da coluna deve ficar desabilitado enquanto salva');
  assert.match(busyCheck.toastText, /Aguarde, a operação anterior ainda está em andamento/i);
  await wait(350);

  // D99: simular erro de rede ao mover -> rollback para COL_PROP
  await page.evaluate(() => { window.__MOCK.leadSaveDelayMs = 0; window.__MOCK.failNextLeadSave = true; });
  await page.select('#crmLeadColumnSelect', COL_INIT);
  await wait(250);
  const afterRollback = await page.evaluate(() => ({
    meta: document.querySelector('.crm-detail-meta')?.textContent || '',
    selVal: document.getElementById('crmLeadColumnSelect')?.value || ''
  }));
  assert.match(afterRollback.meta, /Coluna: Proposta Enviada/, `D99: rollback falhou no header: ${afterRollback.meta}`);
  assert.equal(afterRollback.selVal, COL_PROP, 'D99: select deveria voltar para Proposta Enviada apos erro');
  console.log('   OK: D97, D98 e D99 verificados no browser!');

  // =========================================================================
  // 3) D06: Excluir lead (livre vs convertido)
  // =========================================================================
  console.log('3) Testando D06 (Excluir lead admin — livre vs convertido)...');
  const openTabBeforeDel = await page.$eval('.crm-tabs button[data-tab="open"] span', el => Number(el.textContent));
  const delBtn = await page.$(`[data-action="crmDeleteLead"][data-id="${LEAD_OPEN}"]`);
  assert.ok(delBtn, 'D06: botao Excluir lead deve existir para admin em lead nao convertido');
  await delBtn.click();
  await wait(250);
  const openTabAfterDel = await page.$eval('.crm-tabs button[data-tab="open"] span', el => Number(el.textContent));
  assert.equal(openTabAfterDel, openTabBeforeDel - 1, 'D06/D97: contador Em andamento deve decrementar imediatamente');
  const lastConfirm = await page.evaluate(() => window.__confirmMessages.at(-1)?.msg || '');
  assert.match(lastConfirm, /1 orçamento\(s\)\/entrevista\(s\)/i, `D06: confirmacao deve informar entrevistas vinculadas: ${lastConfirm}`);

  // Abrir lead convertido -> botao Excluir lead deve estar DESABILITADO com tooltip exato
  await page.click('[data-action="crmTab"][data-tab="won"]');
  await wait(100);
  await page.evaluate((id) => {
    const btn = document.querySelector(`[data-action="crmDetail"][data-id="${id}"]`);
    btn.click();
  }, LEAD_CONV);
  await page.waitForSelector('.crm-detail');
  const convDelState = await page.evaluate(() => {
    const b = document.querySelector('.crm-delete-lead-btn');
    return { exists: !!b, disabled: !!b?.disabled, title: b?.getAttribute('title') || '' };
  });
  assert.equal(convDelState.exists, true);
  assert.equal(convDelState.disabled, true, 'D06: botao Excluir lead deve ficar desabilitado para lead convertido');
  assert.equal(convDelState.title, 'Este lead já virou aluno/matrícula e não pode ser excluído. Para tirá-lo do quadro, use Não convertido ou Fechado.');
  await page.click('[data-action="crmCloseDrawer"]');
  console.log('   OK: D06 verificado no browser!');

  // =========================================================================
  // 4) D18: Pacotes exibem "Não informada — edite o pacote" quando sem duracao
  // =========================================================================
  console.log('4) Testando D18 (tela Pacotes)...');
  await page.evaluate(() => document.querySelector('[data-action="navigate"][data-page="packages"]').click());
  await page.waitForSelector('.content table');
  const pkgTableText = await page.$eval('#pageContent', el => el.textContent);
  assert.ok(pkgTableText.includes('Semestral (6 meses)'), 'D18: pacote semestral deve exibir Semestral (6 meses)');
  assert.ok(pkgTableText.includes('Anual (12 meses)'), 'D18: pacote anual deve exibir Anual (12 meses)');
  assert.ok(pkgTableText.includes('Não informada — edite o pacote'), 'D18: pacote sem duracao deve exibir texto explicativo');
  console.log('   OK: D18 verificado no browser!');

  // =========================================================================
  // 5) D40 + D46 + D73 + N4: Matricula manual, parcelas por pacote, ongoing review, duo start_date
  // =========================================================================
  console.log('5) Testando D40 + D46 + D73 + N4 (formularios de matricula)...');
  await page.evaluate((sid) => window.campanellaTest.manualEnrollmentForm(sid, 'new'), S2);
  await page.waitForSelector('#manualEnrollmentForm');

  // D40: escolher pacote Anual (12 meses) -> installments muda de 6 para 12
  await page.select('#manualPackage', PKG_ANU);
  await wait(100);
  const instAfterAnu = await page.$eval('#manualEnrollmentForm input[name="installments"]', el => el.value);
  assert.equal(instAfterAnu, '12', `D40: ao escolher pacote Anual, parcelas deveria ir para 12 (veio ${instAfterAnu})`);

  // D40: usuario digita 10 -> userEdited='1' -> trocar para Semestral mantem 10
  await page.evaluate(() => {
    const inp = document.querySelector('#manualEnrollmentForm input[name="installments"]');
    inp.value = '10';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.select('#manualPackage', PKG_SEM);
  await wait(100);
  const instAfterManual = await page.$eval('#manualEnrollmentForm input[name="installments"]', el => el.value);
  assert.equal(instAfterManual, '10', `D40: parcelas editadas manualmente (10) nao devem ser sobrescritas (veio ${instAfterManual})`);

  // N4: mudar modalidade para Dupla + selecionar 1 horario (Quarta) + alterar start_date -> preview recalcula end_date automaticamente
  await page.select('#manualEnrollmentForm select[name="class_type"]', 'dupla');
  await wait(150);
  await page.evaluate((t1) => {
    const f = document.getElementById('manualEnrollmentForm');
    f.elements.teacher_id.value = t1;
    f.elements.teacher_id.dispatchEvent(new Event('change', { bubbles: true }));
  }, T1);
  await wait(150);
  await page.evaluate((slotWed) => {
    const f = document.getElementById('manualEnrollmentForm');
    f.querySelectorAll('input[name="cal_slot"]').forEach(cb => { cb.checked = (cb.value === slotWed); });
    const cb = f.querySelector(`input[name="cal_slot"][value="${slotWed}"]`);
    if (cb) cb.dispatchEvent(new Event('change', { bubbles: true }));
  }, SLOT_WED);
  await wait(200);
  const n4Diag = await page.evaluate(() => {
    const f = document.getElementById('manualEnrollmentForm');
    return {
      endDate: f?.elements.end_date?.value,
      startDate: f?.elements.start_date?.value,
      lessonsCount: f?.elements.lessons_count?.value,
      weeklyFreq: f?.elements.weekly_frequency?.value,
      pkg: f?.elements.package_id?.value,
      teacher: f?.elements.teacher_id?.value,
      checked: [...(f?.querySelectorAll('input[name="cal_slot"]:checked') || [])].map(x => x.value),
      allSlotsInDom: [...(f?.querySelectorAll('input[name="cal_slot"]') || [])].map(x => x.value),
      snapSlots: window.campanellaTest.calendar.data()?.slots?.length,
      pickerHtml: f?.querySelector('#calPickerHost')?.innerHTML?.slice(0, 200),
      calResult: f?.querySelector('[data-cal-result]')?.textContent || '',
      previews: window.__MOCK.rpcLog.filter(x => x.fn === 'calendar_preview').slice(-3)
    };
  });
  const endBeforeStartShift = n4Diag.endDate;
  assert.ok(endBeforeStartShift && /^\d{4}-\d{2}-\d{2}$/.test(endBeforeStartShift), `N4: previa inicial deveria preencher end_date. Diag: ${JSON.stringify(n4Diag)}`);
  await page.evaluate(() => {
    const inp = document.querySelector('#manualEnrollmentForm input[name="start_date"]');
    inp.value = '2027-02-01';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await wait(200);
  const endAfterStartShift = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);
  assert.notEqual(endAfterStartShift, endBeforeStartShift, 'N4: alterar start_date em dupla deve recalcular end_date na previa');
  assert.ok(endAfterStartShift > '2027-02-01', `N4: end_date (${endAfterStartShift}) deve ser posterior ao novo start_date 2027-02-01`);
  await page.evaluate(() => window.campanellaTest.closeModal());

  // D46 + D73: Matricula em andamento (ongoing) -> start_date NAO altera end_date; etapa 2 mostra Pacote, Horarios e Valores (somente registro)
  await page.evaluate((sid) => window.campanellaTest.manualEnrollmentForm(sid, 'ongoing'), S2);
  await page.waitForSelector('#manualEnrollmentForm');
  await page.evaluate((t1, pkgSem, slotMon, slotWed) => {
    const f = document.getElementById('manualEnrollmentForm');
    f.elements.package_id.value = pkgSem;
    f.elements.package_id.dispatchEvent(new Event('change', { bubbles: true }));
    f.elements.teacher_id.value = t1;
    f.elements.teacher_id.dispatchEvent(new Event('change', { bubbles: true }));
    // Testar D46: mesmo em modo recurrence, mudar start_date nao altera end_date em ongoing
    f.elements.enrollment_mode.value = 'recurrence';
    f.elements.end_date.value = '2027-03-31';
    f.elements.start_date.value = '2026-06-01';
    f.elements.start_date.dispatchEvent(new Event('change', { bubbles: true }));
  }, T1, PKG_SEM, SLOT_MON, SLOT_WED);
  await wait(120);
  const d46EndKept = await page.$eval('#manualEnrollmentForm input[name="end_date"]', el => el.value);
  assert.equal(d46EndKept, '2027-03-31', `D46: start_date em matricula em andamento nao pode sobrescrever end_date (veio ${d46EndKept})`);

  // Voltar para modo package e preencher campos da etapa 1 para ver a revisao D73
  await page.evaluate((slotMon, slotWed) => {
    const f = document.getElementById('manualEnrollmentForm');
    f.elements.enrollment_mode.value = 'package';
    f.elements.course.value = 'Inglês';
    f.elements.start_date.value = '2026-08-01';
    f.elements.end_date.value = '2027-03-31';
    f.elements.remaining_lessons.value = '12';
    f.elements.total_amount.value = '2400';
    f.elements.installments.value = '6';
    f.elements.installment_amount.value = '400';
    if (f.elements.remaining_installments) f.elements.remaining_installments.value = '3';
    if (f.elements.next_due_date) f.elements.next_due_date.value = '2027-01-10';
    [slotMon, slotWed].forEach(sid => {
      const cb = f.querySelector(`input[name="cal_slot"][value="${sid}"]`);
      if (cb) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    });
  }, SLOT_MON, SLOT_WED);
  await wait(150);
  await page.evaluate(() => document.getElementById('manualEnrollmentForm').requestSubmit());
  await page.waitForSelector('#ongoingReviewBox', { timeout: 5000 });
  const reviewText = await page.$eval('#ongoingReviewBox', el => el.textContent);
  assert.ok(reviewText.includes('TESTE DEV Semestral 2x'), 'D73: revisao deve exibir Pacote');
  assert.ok(reviewText.includes('Seg 19:00 (60 min) · Qua 19:00 (60 min)'), `D73: revisao deve exibir Horarios formatados: ${reviewText}`);
  assert.ok(reviewText.includes('Valores (somente registro)'), 'D73: revisao deve exibir secao Valores (somente registro)');
  assert.ok(reviewText.includes('Parcelas restantes') && reviewText.includes('3'), 'D73: revisao deve exibir Parcelas restantes');
  assert.ok(reviewText.includes('Próximo vencimento') && reviewText.includes('10/01/2027'), 'D73: revisao deve exibir Proximo vencimento');
  assert.ok(!/em atraso|\bpago\b/i.test(reviewText), 'D73: nao pode inventar status de pagamento');
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v899_d73_ongoing_review.png') });
  await page.evaluate(() => window.campanellaTest.closeModal());
  console.log('   OK: D40, D46, D73 e N4 verificados no browser!');

  // =========================================================================
  // 6) D30: Importacao CSV de alunos rejeita data de nascimento do responsavel invalida (31/02/1980)
  // =========================================================================
  console.log('6) Testando D30 (CSV alunos menor — data de nascimento do responsavel)...');
  await page.evaluate(() => document.querySelector('[data-action="navigate"][data-page="directory"]').click());
  await wait(150);
  await page.evaluate(() => {
    window.__alerts = [];
    window.campanellaAlert = async (msg, title) => { window.__alerts.push({ msg, title }); };
  });
  // Abrir modal com #csvForm para testar o handler real de csvForm em js/app.js (D30)
  const openCsvForm = () => page.evaluate(() => {
    const m = document.getElementById('modal');
    const c = document.getElementById('modal-body');
    c.innerHTML = `<form id="csvForm"><input type="file" name="csv_file" accept=".csv,text/csv" required><button class="btn" type="submit">Importar alunos</button></form>`;
    if (!m.open) m.showModal();
  });
  await openCsvForm();
  await page.waitForSelector('#csvForm');
  const csvBadMinor = [
    'nome_completo;cpf;email;telefone;data_nascimento;cep;endereco;responsavel_nome;responsavel_cpf;responsavel_telefone;responsavel_email;responsavel_data_nascimento;responsavel_cep;responsavel_endereco',
    'TESTE DEV Menor Invalido;52998224725;m1@example.invalid;11999990001;10/05/2015;01001000;Rua A 10;TESTE DEV Resp;11144477735;11999990002;r1@example.invalid;31/02/1980;01001000;Rua A 10'
  ].join('\n');
  fs.writeFileSync('/tmp/teste_dev_d30_bad.csv', csvBadMinor, 'utf8');
  await (await page.$('#csvForm input[type="file"]')).uploadFile('/tmp/teste_dev_d30_bad.csv');
  await page.click('#csvForm button[type="submit"]');
  await wait(250);
  const d30BadAlert = await page.evaluate(() => window.__alerts.at(-1)?.msg || '');
  assert.match(d30BadAlert, /Data de nascimento do responsável inválida/i, `D30: deveria rejeitar 31/02/1980: ${d30BadAlert}`);

  // Agora testar com 15/02/1980 -> aceito!
  await openCsvForm();
  await page.waitForSelector('#csvForm');
  const csvGoodMinor = csvBadMinor.replace('31/02/1980', '15/02/1980').replace('TESTE DEV Menor Invalido', 'TESTE DEV Menor Valido');
  fs.writeFileSync('/tmp/teste_dev_d30_good.csv', csvGoodMinor, 'utf8');
  await (await page.$('#csvForm input[type="file"]')).uploadFile('/tmp/teste_dev_d30_good.csv');
  await page.click('#csvForm button[type="submit"]');
  await wait(250);
  const d30GoodSaved = await page.evaluate(() => window.__MOCK.STATE.students.some(s => s.full_name === 'TESTE DEV Menor Valido' && s.guardian_birth_date === '1980-02-15'));
  assert.equal(d30GoodSaved, true, 'D30: menor com data valida 15/02/1980 deveria ser importado');
  console.log('   OK: D30 verificado no browser!');

  // =========================================================================
  // 7) D101: Aditivo contratual passa change_end_date e exibe toast de pendencias
  // =========================================================================
  console.log('7) Testando D101 (aditivo contratual UI)...');
  await page.evaluate((cid) => {
    window.__MOCK.addendumPendingCount = 3;
    window.campanellaTest.ui.page = 'contracts';
    window.campanellaTest.render();
    document.querySelector(`[data-action="contractAddendum"][data-id="${cid}"]`)?.click();
  }, C1);
  await page.waitForSelector('#contractAddendumForm');
  await page.type('#contractAddendumForm input[name="reason"]', 'TESTE DEV Troca de grade sem mudar termino');
  await page.click('#contractAddendumForm button[type="submit"]');
  await wait(250);
  const d101Check = await page.evaluate(() => ({
    rpc: window.__MOCK.rpcLog.filter(x => x.fn === 'apply_contract_addendum').at(-1),
    toast: document.getElementById('toast')?.textContent || ''
  }));
  assert.equal(d101Check.rpc.args.p_data.change_end_date, false, 'D101: change_end_date deve ser false quando data final nao mudou');
  assert.match(d101Check.toast, /3 aula\(s\) ficaram em A reagendar.*O término do contrato não foi alterado/i, `D101: toast inesperado: ${d101Check.toast}`);
  console.log('   OK: D101 verificado no browser!');

  // =========================================================================
  // 8) D72 + D70/D71: Troca rapida de perfil (Slow 3G fora de ordem) + offline retry + D70 p_from_date=today
  // =========================================================================
  console.log('8) Testando D72 (troca rapida de perfil + erro/retry) e D70/D71 (p_from_date)...');
  // Configurar resposta de S1 mais LENTA (350ms) que S3 (40ms) para simular race condition!
  await page.evaluate((s1, s2, s3) => {
    window.__MOCK.studentProfileDelays = { [s1]: 350, [s2]: 180, [s3]: 40 };
    // Disparar 10 trocas rapidas terminando em S3
    const seq = [s1, s2, s3, s1, s2, s1, s3, s2, s1, s3];
    for (const sid of seq) window.campanellaTest.studentDetail(sid);
  }, S1, S2, S3);
  await wait(550);
  const finalProfileTitle = await page.$eval('#pageContent', el => el.textContent);
  assert.ok(finalProfileTitle.includes('TESTE DEV Aluno Gama'), `D72: ultimo aluno clicado (Gama) deve prevalecer! Texto: ${finalProfileTitle.slice(0, 200)}`);
  assert.ok(!finalProfileTitle.includes('TESTE DEV Aluno Alfa'), 'D72: resposta lenta de Alfa nao pode sobrescrever Gama');

  // Testar erro offline + botao "Tentar de novo"
  await page.evaluate((s1) => {
    window.__MOCK.studentProfileDelays = {};
    window.__MOCK.failStudentProfile = true;
    window.campanellaTest.studentDetail(s1);
  }, S1);
  await wait(200);
  const retryBtnExists = await page.$('[data-action="retryStudentProfile"]');
  assert.ok(retryBtnExists, 'D72: erro ao abrir perfil deve exibir botao Tentar de novo');
  await page.evaluate(() => { window.__MOCK.failStudentProfile = false; });
  await retryBtnExists.click();
  await wait(250);
  const recoveredText = await page.$eval('#pageContent', el => el.textContent);
  assert.ok(recoveredText.includes('TESTE DEV Aluno Alfa'), 'D72: clicar em Tentar de novo deve carregar o perfil do aluno');

  // D70/D71: Abrir modal "Alterar professor e horarios" no perfil do aluno e confirmar com data = hoje
  await page.click('[data-action="calEditStudentSlots"]');
  await page.waitForSelector('#calStudentSlotsForm');
  const schedSummary = await page.evaluate((slotTue) => {
    const f = document.getElementById('calStudentSlotsForm');
    f.querySelectorAll('input[name="cal_student_slot"]').forEach(cb => { cb.checked = (cb.value === slotTue); });
    const tueCb = f.querySelector(`input[name="cal_student_slot"][value="${slotTue}"]`);
    tueCb.dispatchEvent(new Event('change', { bubbles: true }));
    return document.getElementById('calScheduleModeSummary')?.textContent || '';
  }, SLOT_TUE);
  assert.match(schedSummary, /mesma semana/i, `D71: resumo deve mencionar mesma semana: ${schedSummary}`);
  assert.match(schedSummary, /A reagendar/i, `D71: resumo deve mencionar A reagendar: ${schedSummary}`);
  await page.click('#calStudentSlotsForm button[type="submit"]');
  await wait(250);
  const d70Rpc = await page.evaluate(() => window.__MOCK.rpcLog.filter(x => x.fn === 'calendar_update_student_schedule').at(-1));
  assert.equal(d70Rpc.args.p_from_date, todayISO(), `D70: front deve SEMPRE enviar p_from_date mesmo quando igual a hoje! Recebeu: ${JSON.stringify(d70Rpc.args)}`);
  console.log('   OK: D72 e D70/D71 verificados no browser!');

  // =========================================================================
  // 9) D91: Cores distintas no Mes (Claro e Escuro) + Capturas de tela
  // =========================================================================
  console.log('9) Testando D91 (cores distintas no Calendario V9 Mes — claro e escuro)...');
  await page.evaluate(() => document.querySelector('[data-action="navigate"][data-page="calendar"]').click());
  await page.waitForSelector('.cc-container');
  await page.click('[data-action="calV9Mode"][data-mode="month"]');
  await wait(300);

  const checkColors = async (theme) => {
    await page.evaluate((t) => {
      document.documentElement.setAttribute('data-theme', t);
      document.body.classList.toggle('theme-dark', t === 'dark');
    }, theme);
    await wait(150);
    return await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const get = (v) => cs.getPropertyValue(v).trim();
      return {
        completedBg: get('--cc-completed-bg'),
        completedBorder: get('--cc-completed-border'),
        pendingBg: get('--cc-pending-bg'),
        pendingBorder: get('--cc-pending-border'),
        makeupBg: get('--cc-makeup-bg'),
        makeupBorder: get('--cc-makeup-border')
      };
    });
  };

  const lightColors = await checkColors('light');
  assert.equal(lightColors.pendingBg, '#fef9c3');
  assert.equal(lightColors.pendingBorder, '#ca8a04');
  assert.equal(lightColors.makeupBg, '#cffafe');
  assert.equal(lightColors.makeupBorder, '#0891b2');
  assert.notEqual(lightColors.completedBg, lightColors.pendingBg);
  assert.notEqual(lightColors.completedBg, lightColors.makeupBg);
  assert.notEqual(lightColors.pendingBg, lightColors.makeupBg);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v899_d91_month_light.png') });

  const darkColors = await checkColors('dark');
  assert.equal(darkColors.pendingBg, '#422006');
  assert.equal(darkColors.pendingBorder, '#facc15');
  assert.equal(darkColors.makeupBg, '#083344');
  assert.equal(darkColors.makeupBorder, '#22d3ee');
  assert.notEqual(darkColors.completedBg, darkColors.pendingBg);
  assert.notEqual(darkColors.completedBg, darkColors.makeupBg);
  assert.notEqual(darkColors.pendingBg, darkColors.makeupBg);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'v899_d91_month_dark.png') });

  // Conferir 0 erros nao esperados de JS
  assert.equal(pageErrors.length, 0, `Erros JS inesperados na pagina: ${pageErrors.join(' | ')}`);
  console.log('   OK: D91 claro e escuro + prints capturados!');
  console.log('\n✅ TODOS OS TESTES E2E EM BROWSER (v8.9.9) PASSARAM SEM ERROS!');
} finally {
  await browser.close();
  server.close();
}
