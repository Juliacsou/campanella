import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.58.0';
import {generateContractPdf} from './pdf-contract.js?v=8.11.0';
import {CONTRACT_RESERVED, CONTRACT_MARKER, analyzeContractMarkers, validateConvertedTemplate} from './contract-fields.js?v=8.11.0';
import {createCRM, decodeBudgetData} from './crm.js?v=8.11.0';
import {createCalendar} from './calendar-v6.js?v=8.11.0';
import {weeklyPickerMarkup,initWeeklyPicker,updateWeeklyPickerIndicators} from './calendar-week-picker.js?v=8.11.0';
import {parseCSV,isoDate} from './csv.js?v=8.11.0';
import {createOnboarding} from './onboarding-v67.js?v=8.11.0';
import {startStudentPortal} from './student-portal.js?v=8.11.0';
import {$,$$,safe,safeAttr,money,today,dateBR,days,fullDays,addDays,endDate,diffDays,onlyDigits,cpfValid,sha256,randomToken,plusMonth,valuesFor,contractHTML,formData,options,input,tag,amountWords} from './utils.js?v=8.11.0';
// Campanella V4 - multi-escolas, licencas e administracao.
// Esta e uma chave publica, segura para uso em frontend com RLS corretamente configurado.
// Nunca incluir chave secret ou service_role neste arquivo.
const SUPA_URL = 'https://tyxmskdgbnrcaacwwkhi.supabase.co';
const KEY = 'sb_publishable_Q9UBmlwOl9S5Ew7UwLn_rw_U-iHrCqF';
const IS_PUBLIC_PORTAL = typeof location !== 'undefined' && location.hash.startsWith('#portal/');
const sb = IS_PUBLIC_PORTAL
 ? createClient(SUPA_URL, KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } })
 : createClient(SUPA_URL, KEY);
// Campanella V6: calendario interno. As integracoes de assinaturas/Drive seguem suspensas.
const EXTERNAL_SIGNATURE_ENABLED=false;
const dueCancellationsCheckedSchools=new Set();
const db={leads:[],interviews:[],packages:[],students:[],contracts:[],enrollments:[],profiles:[],teachers:[],contract_types:[],school_settings:[],interview_invites:[],external_signatures:[],crm_followups:[],crm_appointments:[],crm_activities:[],crm_pipeline_columns:[],crm_tags:[]};
const ui={page:'dashboard',user:null,role:null,teacherId:null,teacherSchoolName:null,teacherAccess:[],schoolId:null,schools:[],memberships:[],schoolMembers:[],schoolAdmins:null,emailConfirmCallback:false,isPlatformAdmin:false,schoolLicense:null,licenseActive:false,licenseChecking:true,licenses:[],platformSchools:[],platformProfiles:[],platformKeys:[],platformEvents:[],platformRenewalKeys:[],platformSearch:'',platformFilter:'all',newlyIssuedKey:null,driveConnection:null,search:'',expiry:'all',leadStatus:'all',interviewStatus:'all',contractStatus:'all',enrollmentTab:'current',studentTab:'active',studentId:null,studentReturnPage:'directory',contractTab:'current',interviewTab:'current',sidebarCollapsed:(()=>{try{return localStorage.getItem('campanella:sidebar-collapsed')==='true';}catch(e){return false;}})(),expandedNavGroups:null};

// Campanella V7.2 - Planos de Uso, Limites e Adicionais
const PLAN_CONFIGS={
 crm:{id:'crm',name:'CRM',badgeClass:'pill-crm',price:69,baseStudents:0,baseTeachers:0,crmOnly:true,desc:'Somente CRM'},
 essencial:{id:'essencial',name:'Essencial',badgeClass:'pill-essencial',price:129,baseStudents:30,baseTeachers:3,crmOnly:false,desc:'30 alunos + 3 professores'},
 profissional:{id:'profissional',name:'Profissional',badgeClass:'pill-profissional',price:179,baseStudents:50,baseTeachers:5,crmOnly:false,desc:'50 alunos + 5 professores'},
 avancado:{id:'avancado',name:'Avançado',badgeClass:'pill-avancado',price:279,baseStudents:100,baseTeachers:10,crmOnly:false,desc:'100 alunos + 10 professores'},
 ilimitado:{id:'ilimitado',name:'Ilimitado (Legado)',badgeClass:'pill-signed',price:0,baseStudents:999999,baseTeachers:999999,crmOnly:false,desc:'Sem limites de alunos e professores'}
};
const ADDON_PRICES={studentPack:15,studentPackSize:10,teacher:10};
const MANAGEMENT_PAGES=['directory','students','teachers','calendar','packages','contracts','templates'];

function currentSchoolLicense(){
 return (typeof ui!=='undefined'&&ui.schoolLicense)||((typeof ui!=='undefined'&&ui.schoolId&&typeof schoolLicense==='function')?schoolLicense(ui.schoolId):null);
}
function resolveLicensePlan(l){
 if(!l){
  const activeLic=currentSchoolLicense();
  if(activeLic?.plan)return String(activeLic.plan).toLowerCase();
  return 'ilimitado';
 }
 if(l.plan)return String(l.plan).toLowerCase();
 if(l.kind==='cortesia'||String(l.note||'').toLowerCase().includes('legado'))return 'ilimitado';
 return 'ilimitado';
}
function getSchoolPlanConfig(l){
 const lic=(l!==undefined)?l:currentSchoolLicense();
 const planKey=resolveLicensePlan(lic);
 return PLAN_CONFIGS[planKey]||PLAN_CONFIGS.ilimitado;
}
function schoolPlanLimits(l){
 const lic=(l!==undefined)?l:currentSchoolLicense();
 const cfg=getSchoolPlanConfig(lic);
 const isUnlimited=cfg.id==='ilimitado'||cfg.baseTeachers>=999999;
 const packs=Math.max(0,Number(lic?.extra_students_packs||0));
 const extraProfs=Math.max(0,Number(lic?.extra_teachers||0));
 const maxStudents=cfg.crmOnly?0:(isUnlimited?999999:cfg.baseStudents+(packs*ADDON_PRICES.studentPackSize));
 const maxTeachers=cfg.crmOnly?0:(isUnlimited?999999:cfg.baseTeachers+extraProfs);
 const monthlyPrice=cfg.price+(packs*ADDON_PRICES.studentPack)+(extraProfs*ADDON_PRICES.teacher);
 return {
  plan:cfg.id,
  planName:cfg.name,
  badgeClass:cfg.badgeClass,
  crmOnly:cfg.crmOnly,
  desc:cfg.desc,
  baseStudents:cfg.baseStudents,
  extraStudentsPacks:packs,
  extraStudents:packs*ADDON_PRICES.studentPackSize,
  maxStudents,
  baseTeachers:cfg.baseTeachers,
  extraTeachers:extraProfs,
  maxTeachers,
  basePrice:cfg.price,
  monthlyPrice,
  isUnlimited
 };
}
function currentSchoolActiveStudentsCount(){
 return (db.students||[]).filter(s=>studentCategory(s)==='active').length;
}
function currentSchoolActiveTeachersCount(){
 return (db.teachers||[]).filter(t=>t.active!==false).length;
}
function isCurrentSchoolCrmOnly(){
 const l=ui.schoolLicense||schoolLicense(ui.schoolId);
 return !!getSchoolPlanConfig(l).crmOnly;
}
function licensePlanOptions(selected='essencial',includeUnlimited=false){
 const plans=[
  ['crm','CRM · Somente CRM (R$ 69/mês)'],
  ['essencial','Essencial · 30 alunos + 3 professores (R$ 129/mês)'],
  ['profissional','Profissional · 50 alunos + 5 professores (R$ 179/mês)'],
  ['avancado','Avançado · 100 alunos + 10 professores (R$ 279/mês)']
 ];
 if(includeUnlimited) plans.push(['ilimitado','Ilimitado · Legado sem restrições (R$ 0/mês)']);
 return `<label class="field"><span>Plano da licença</span><select name="plan" id="licensePlanSelector">${plans.map(([v,n])=>`<option value="${v}" ${v===selected?'selected':''}>${n}</option>`).join('')}</select></label>`;
}
function licenseAddonsFields(packs=0,teachers=0){
 return `<div class="license-addons-grid" id="licenseAddonsGrid">
  <label class="field"><span>Pacotes de +10 alunos (+R$ 15/mês cada)</span><input type="number" name="extra_students_packs" id="licenseExtraPacks" min="0" max="100" value="${Number(packs)||0}"></label>
  <label class="field"><span>Professores extras (+R$ 10/mês cada)</span><input type="number" name="extra_teachers" id="licenseExtraTeachers" min="0" max="50" value="${Number(teachers)||0}"></label>
 </div>
 <div class="license-pricing-calc" id="licenseCalcPreview"></div>`;
}
function updateLicenseCalcPreview(formEl){
 if(!formEl)return;
 const planKey=formEl.elements.plan?.value||'essencial';
 const packs=Math.max(0,Number(formEl.elements.extra_students_packs?.value||0));
 const extraProfs=Math.max(0,Number(formEl.elements.extra_teachers?.value||0));
 const cfg=PLAN_CONFIGS[planKey]||PLAN_CONFIGS.essencial;
 const previewEl=formEl.querySelector('#licenseCalcPreview');
 if(!previewEl)return;
 const addonsGrid=formEl.querySelector('#licenseAddonsGrid');
 if(cfg.crmOnly){
  if(addonsGrid)addonsGrid.style.display='none';
  previewEl.innerHTML=`<div class="calc-pill crm-calc"><b>Plano Somente CRM:</b> Sem gestão de alunos e professores. Total: <strong>R$ ${cfg.price},00 / mês</strong></div>`;
  return;
 }
 if(addonsGrid)addonsGrid.style.display='grid';
 const totalStudents=cfg.baseStudents>=999999?'Ilimitado':(cfg.baseStudents+(packs*10));
 const totalProfs=cfg.baseTeachers>=999999?'Ilimitado':(cfg.baseTeachers+extraProfs);
 const totalMonthly=cfg.price+(packs*15)+(extraProfs*10);
 previewEl.innerHTML=`<div class="calc-pill"><span>Capacidade total: <strong>${totalStudents} alunos ativos</strong> · <strong>${totalProfs} professores</strong></span><span>Mensalidade estimada: <strong>R$ ${totalMonthly},00 / mês</strong></span></div>`;
}
function planUpgradeBlockedView(page){
 const pageLabels={
  directory:'Cadastro de Alunos',
  students:'Gestão de Matrículas',
  teachers:'Equipe de Professores',
  calendar:'Agenda e Calendário de Aulas',
  packages:'Pacotes de Cursos',
  contracts:'Contratos Digitais',
  templates:'Modelos de Contratos'
 };
 const label=pageLabels[page]||'esta ferramenta';
 return `${heading('Plano CRM','Recurso exclusivo dos Planos de Gestão',`A ferramenta <b>${safe(label)}</b> está disponível nos planos de gestão escolar.`)}
 <section class="panel plan-upgrade-panel">
  <div class="plan-upgrade-hero">
   <div class="plan-upgrade-icon">${ico('lock',32)}</div>
   <h2>Desbloqueie ${safe(label)} para sua escola</h2>
   <p>Sua escola está utilizando o plano <strong>CRM (Somente CRM · R$ 69/mês)</strong>. Para gerenciar alunos, matrículas, contratos digitais e agenda de professores, faça upgrade para um dos nossos planos de gestão completos.</p>
  </div>
  <div class="plans-comparison-grid">
   <div class="plan-tier-card">
    <div class="plan-tier-head">
     <span class="pill pill-essencial">Essencial</span>
     <div class="plan-tier-price">R$ 129<span>/mês</span></div>
     <p class="plan-tier-cap">30 alunos ativos + 3 professores</p>
    </div>
    <ul class="plan-tier-features">
     <li>${ico('check',14)} CRM completo de leads e fichas</li>
     <li>${ico('check',14)} Gestão de alunos e matrículas</li>
     <li>${ico('check',14)} Contratos digitais com assinatura</li>
     <li>${ico('check',14)} Agenda dos professores</li>
    </ul>
   </div>
   <div class="plan-tier-card is-popular">
    <div class="plan-tier-head">
     <span class="pill pill-profissional">Profissional</span>
     <div class="plan-tier-price">R$ 179<span>/mês</span></div>
     <p class="plan-tier-cap">50 alunos ativos + 5 professores</p>
    </div>
    <ul class="plan-tier-features">
     <li>${ico('check',14)} Todos os recursos do Essencial</li>
     <li>${ico('check',14)} Mais capacidade para escolas em crescimento</li>
     <li>${ico('check',14)} Suporte a upgrades de capacidade</li>
    </ul>
   </div>
   <div class="plan-tier-card">
    <div class="plan-tier-head">
     <span class="pill pill-avancado">Avançado</span>
     <div class="plan-tier-price">R$ 279<span>/mês</span></div>
     <p class="plan-tier-cap">100 alunos ativos + 10 professores</p>
    </div>
    <ul class="plan-tier-features">
     <li>${ico('check',14)} Todos os recursos liberados</li>
     <li>${ico('check',14)} Capacidade expandida para grandes unidades</li>
     <li>${ico('check',14)} Gestão completa sem fricção</li>
    </ul>
   </div>
  </div>
  <div class="plan-upgrade-addons-box">
   <h3>Upgrades e adicionais sob medida</h3>
   <p>Você também pode contratar capacidade extra a qualquer momento:</p>
   <div class="plan-addons-chips">
    <span><b>+10 alunos ativos:</b> R$ 15/mês</span>
    <span><b>+1 professor ativo:</b> R$ 10/mês</span>
   </div>
  </div>
  <div class="plan-upgrade-cta">
   <button class="btn" data-action="navigate" data-page="leads">${ico('leads',16)} Continuar usando CRM</button>
   <button class="btn light" data-action="contactUpgradeSupport">${ico('school',16)} Solicitar upgrade de plano</button>
  </div>
 </section>`;
}
function contactUpgradeModal(){
 const s=currentSchool();
 const l=ui.schoolLicense;
 const limits=schoolPlanLimits(l);
 showModal(`<div class="eyebrow">Atendimento Campanella</div><h2>Upgrade de plano e adicionais</h2>
 <p class="modal-intro">Personalize a capacidade de <b>${safe(s.name||'sua escola')}</b> de acordo com o crescimento da sua unidade.</p>
 <div class="detail-grid" style="margin-bottom:16px">
  <div class="detail-item"><span>Plano atual</span><strong><span class="pill ${limits.badgeClass}">${limits.planName}</span></strong></div>
  <div class="detail-item"><span>Capacidade</span><strong>${limits.crmOnly?'Somente CRM':`${limits.maxStudents} alunos · ${limits.maxTeachers} profs`}</strong></div>
 </div>
 <div class="upgrade-contact-card">
  <h3>Opções de ampliação:</h3>
  <ul style="margin:12px 0 16px 20px;line-height:1.7;">
   <li><b>Upgrade para Profissional (50 alunos + 5 profs):</b> R$ 179/mês</li>
   <li><b>Upgrade para Avançado (100 alunos + 10 profs):</b> R$ 279/mês</li>
   <li><b>Pacote de +10 alunos ativos:</b> R$ 15/mês</li>
   <li><b>+1 professor ativo:</b> R$ 10/mês</li>
  </ul>
  <p class="form-note">Fale diretamente com o suporte da plataforma para liberar imediatamente a nova capacidade sem perder nenhum dado ou contrato existente.</p>
 </div>
 <div class="form-footer"><button type="button" class="btn" data-action="close">Entendi</button></div>`);
}

function platformPlansShowcase(currentPlanId = null){
 const plans = [
  {
   id: 'crm',
   name: 'CRM',
   badgeClass: 'pill-crm',
   price: 69,
   subtitle: 'Somente CRM',
   students: 'Sem alunos',
   teachers: 'Sem professores',
   features: ['Captação e funil de leads ilimitados', 'Agendamentos e fichas de entrevista', 'Histórico e follow-ups comerciais', 'Sem acesso a matrículas e contratos', 'Sem acesso a grade e agenda docente']
  },
  {
   id: 'essencial',
   name: 'Essencial',
   badgeClass: 'pill-essencial',
   price: 129,
   subtitle: 'Gestão escolar inicial',
   students: '30 alunos ativos',
   teachers: '3 professores ativos',
   features: ['Módulo CRM comercial completo', 'Até 30 alunos com contrato ativo', 'Até 3 professores na grade de horários', 'Geração de contratos digitais e DOCX', 'Controle de turmas e pacotes']
  },
  {
   id: 'profissional',
   name: 'Profissional',
   badgeClass: 'pill-profissional',
   price: 179,
   subtitle: 'Mais escolhido',
   isPopular: true,
   students: '50 alunos ativos',
   teachers: '5 professores ativos',
   features: ['Módulo CRM comercial completo', 'Até 50 alunos com contrato ativo', 'Até 5 professores na grade de horários', 'Geração de contratos digitais e DOCX', 'Controle de turmas e pacotes']
  },
  {
   id: 'avancado',
   name: 'Avançado',
   badgeClass: 'pill-avancado',
   price: 279,
   subtitle: 'Para escolas em crescimento',
   students: '100 alunos ativos',
   teachers: '10 professores ativos',
   features: ['Módulo CRM comercial completo', 'Até 100 alunos com contrato ativo', 'Até 10 professores na grade de horários', 'Geração de contratos digitais e DOCX', 'Controle de turmas e pacotes']
  }
 ];

 return `<section class="panel plans-showcase-panel">
  <div class="panel-head">
   <div>
    <div class="eyebrow">Tabela de pacotes</div>
    <h2>Planos e Níveis de Uso</h2>
   </div>
   <div class="plans-showcase-meta">
    <span><b>Adicionais:</b> +10 alunos (R$ 15/mês) · +1 professor (R$ 10/mês)</span>
   </div>
  </div>
  <div class="panel-body">
   <div class="plans-comparison-grid" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px;">
    ${plans.map(p => {
     const isCurrent = currentPlanId === p.id;
     return `<div class="plan-tier-card ${p.isPopular ? 'is-popular' : ''} ${isCurrent ? 'is-current-plan' : ''}">
      ${isCurrent ? '<div class="plan-current-tag">SEU PLANO ATUAL</div>' : ''}
      <div class="plan-tier-head">
       <span class="pill ${p.badgeClass}">${p.name}</span>
       <div class="plan-tier-price">R$ ${p.price}<span>/mês</span></div>
       <p class="plan-tier-cap">${p.subtitle}</p>
      </div>
      <div class="plan-tier-limits" style="margin-top: 10px; font-size: 13px; line-height: 1.5;">
       <div>${ico('students', 14)} <b>${p.students}</b></div>
       <div>${ico('teachers', 14)} <b>${p.teachers}</b></div>
      </div>
      <ul class="plan-tier-features" style="margin-top: 14px;">
       ${p.features.map(f => `<li>${ico('check', 13)} ${f}</li>`).join('')}
      </ul>
      ${ui.isPlatformAdmin ? `
      <div style="margin-top: auto; padding-top: 16px;">
       <button type="button" class="btn light mini wide" data-action="issueLicense" data-plan="${p.id}">${ico('key', 13)} Gerar chave neste plano</button>
      </div>` : ''}
     </div>`;
    }).join('')}
   </div>
   <div class="plans-showcase-footer" style="margin-top: 16px; padding: 14px 18px; border-radius: 12px; background: rgba(255,255,255,0.03); border: 1px solid var(--camp-border); display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;">
    <div>
     <strong>Upgrades e Adicionais flexíveis:</strong>
     <span class="muted small" style="margin-left: 8px;">Combine pacotes de alunos e professores conforme a necessidade de cada escola.</span>
    </div>
    <div class="plan-addons-chips" style="margin: 0;">
     <span><b>+10 alunos ativos:</b> R$ 15,00/mês</span>
     <span><b>+1 professor ativo:</b> R$ 10,00/mês</span>
    </div>
   </div>
  </div>
 </section>`;
}

const errors=e=>{
 console.error(e);
 toast(e?.message||String(e),true);
 const appEl=document.getElementById('app');
 if(appEl&&appEl.querySelector('.boot')){
  appEl.innerHTML=`<div class="auth-wrap"><div class="auth-card" style="text-align:center;max-width:460px;margin:60px auto;padding:36px 28px;">
   <div class="eyebrow" style="color:var(--camp-danger,#d9534f);margin-bottom:8px;">Falha de inicialização</div>
   <h2 style="margin-bottom:12px;">Não foi possível carregar o sistema</h2>
   <p class="muted" style="font-size:14px;margin-bottom:20px;line-height:1.5;">${safe(e?.message||'Ocorreu um erro ao carregar os dados da plataforma.')}</p>
   <div style="display:flex;flex-direction:column;gap:10px;">
    <button type="button" class="btn" onclick="location.reload()">Recarregar página</button>
    <button type="button" class="btn light" onclick="localStorage.clear();sessionStorage.clear();location.reload()">Limpar dados locais e tentar novamente</button>
   </div>
  </div></div>`;
 }
};
const canAdmin=()=>ui.role==='admin';
let refreshVersion=0;
const lookup=(table,id)=>db[table].find(x=>x.id===id);
const toForm=(id)=>$(id)?.elements;
const attrs=(obj)=>Object.entries(obj).map(([k,v])=>`${k}="${safe(v)}"`).join(' ');
let appBusy=false;
let appBusyTimer=null;
function startBusy(message='Processando sua solicita\u00e7\u00e3o...'){
 if(appBusy)return false;
 appBusy=true;
 const el=document.getElementById('busyOverlay');
 if(el){const label=el.querySelector('[data-busy-label]');if(label)label.textContent=message;}
 clearTimeout(appBusyTimer);
 appBusyTimer=setTimeout(()=>{if(appBusy&&el){el.hidden=false;el.setAttribute('aria-hidden','false');}},180);
 return true;
}
function finishBusy(){appBusy=false;clearTimeout(appBusyTimer);const el=document.getElementById('busyOverlay');if(el){el.hidden=true;el.setAttribute('aria-hidden','true');}}
function contactWhatsAppNumber(contract){
 const student=contract?.student_snapshot||lookup('students',contract?.student_id)||{};
 const lead=lookup('leads',contract?.lead_id)||{};
 let raw=onlyDigits(contract?.kind==='menor'?(student.guardian_phone||lead.phone||student.phone):(student.phone||lead.phone));
 if(raw.length===10||raw.length===11)raw='55'+raw;
 return /^55\d{10,11}$/.test(raw)?raw:'';
}
function openWhatsApp(contract,link){
 const phone=contactWhatsAppNumber(contract);
 if(!phone)throw new Error('Informe um telefone brasileiro com DDD no cadastro do interessado.');
 if(!/^https:\/\//i.test(link))throw new Error('O link local n\u00e3o funciona no celular. Publique a versão atual do Campanella antes de enviar pelo WhatsApp.');
 const name=contract?.student_snapshot?.full_name||lookup('students',contract?.student_id)?.full_name||lookup('leads',contract?.lead_id)?.name||'aluno(a)';
 const text=`Ol\u00e1! Segue seu link seguro para preencher a pr\u00e9-matr\u00edcula de ${name}:\n${link}\n\nEm caso de d\u00favidas, fale com a escola.`;
 const url=`https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
 window.open(url,'_blank','noopener,noreferrer');
}
async function confirmExternalSignature(){
 return await new Promise(resolve=>{
  const dialog=document.getElementById('modal');let settled=false;
  const done=value=>{if(settled)return;settled=true;dialog.removeEventListener('close',cancel);if(dialog.open)closeModal();resolve(value)};
  const cancel=()=>done(false);
  showModal(`<div class="eyebrow">Assinatura eletr\u00f4nica</div><h2>Pronto para assinar?</h2><p class="modal-intro">Seu contrato ser\u00e1 preparado e voc\u00ea ser\u00e1 encaminhado para um <strong>ambiente externo seguro de assinatura</strong>. Confira os dados antes de continuar.</p><p class="form-note">Sua matr\u00edcula s\u00f3 ser\u00e1 conclu\u00edda depois da confirma\u00e7\u00e3o da assinatura. O link de assinatura tamb\u00e9m pode chegar ao seu e-mail.</p><div class="form-footer"><button type="button" class="btn ghost" id="externalSignatureNo">Voltar</button><button type="button" class="btn" id="externalSignatureYes">Abrir assinatura externa</button></div>`);
  dialog.addEventListener('close',cancel,{once:true});
  document.getElementById('externalSignatureNo').addEventListener('click',()=>done(false),{once:true});
  document.getElementById('externalSignatureYes').addEventListener('click',()=>done(true),{once:true});
 });
}
function dismissToast(){
 const el=$('#toast');
 if(!el)return;
 clearTimeout(toast.timeout);
 el.classList.remove('visible');
 if(typeof el.hidePopover==='function'){
  try{
   if(el.matches(':popover-open'))el.hidePopover();
  }catch(e){}
 }
 if(el.parentElement&&el.parentElement!==document.body&&document.body){
  document.body.appendChild(el);
 }
}
function toast(msg,bad=false){
 const el=$('#toast');
 if(!el)return;
 const icon=bad?ico('lock',15):ico('check',15);
 el.innerHTML=`<span class="toast-ico" aria-hidden="true">${icon}</span><span class="toast-msg">${safe(msg)}</span>`;
 el.setAttribute('data-kind',bad?'error':'success');
 el.style.removeProperty('background');
 el.classList.add('visible');
 let usedPopover=false;
 if(typeof el.showPopover==='function'){
  try{
   if(el.matches(':popover-open'))el.hidePopover();
   el.showPopover();
   usedPopover=true;
  }catch(e){}
 }
 if(!usedPopover){
  const m=document.querySelector('dialog[open]:last-of-type')||$('#modal');
  if(m&&m.open&&!m.contains(el)){
   m.appendChild(el);
  }
 }
 clearTimeout(toast.timeout);
 toast.timeout=setTimeout(dismissToast,3900);
}
function lockModalScroll(){document.body.classList.add('modal-open');document.documentElement.classList.add('modal-open');}
function unlockModalScroll(){if(!document.querySelector('dialog[open]')){document.body.classList.remove('modal-open');document.documentElement.classList.remove('modal-open');}}
function showModal(content){const m=$('#modal');if(m)m.classList.remove('crm-lead-drawer');$('#modal-body').innerHTML=content;lockModalScroll();if(!m.open)m.showModal();m.scrollTop=0;}
function closeModal(){const m=$('#modal');if(m){m.classList.remove('crm-lead-drawer');if(m.open)m.close();const b=$('#modal-body');if(b)b.innerHTML='';}const t=$('#toast');if(t&&t.parentElement&&t.parentElement!==document.body&&document.body)document.body.appendChild(t);unlockModalScroll();}
document.addEventListener('click',e=>{const m=$('#modal');if(e.target===m)closeModal();});
function escapeHtmlText(v){return safe(v==null?'':String(v)).replace(/\n/g,'<br>');}
function toModalMessage(message){return Array.isArray(message)?message.join('\n'):String(message||'');}
function independentDialog(body,buttons){
 return new Promise(resolve=>{
  const d=document.createElement('dialog');d.className='camp-app-dialog';
  d.innerHTML=`<div class="camp-app-dialog-content">${body}<div class="form-footer">${buttons.map((b,i)=>`<button type="button" class="btn ${b.secondary?'ghost':''}" data-choice="${i}">${safe(b.label)}</button>`).join('')}</div></div>`;
  const finish=v=>{const t=$('#toast');if(t&&t.parentElement&&t.parentElement!==document.body&&document.body)document.body.appendChild(t);if(d.open)d.close();d.remove();unlockModalScroll();resolve(v)};
  d.addEventListener('cancel',e=>{e.preventDefault();finish(false)},{once:true});
  d.addEventListener('click',e=>{const el=e.target.closest('[data-choice]');if(el)finish(buttons[+el.dataset.choice].value)});
  document.body.append(d);lockModalScroll();d.showModal();d.scrollTop=0;
 });
}
document.addEventListener('close',e=>{if(e.target&&e.target.tagName==='DIALOG')unlockModalScroll();},true);
document.addEventListener('cancel',e=>{if(e.target&&e.target.tagName==='DIALOG')setTimeout(unlockModalScroll,10);},true);
function confirmModal(message,title='Confirmar ação',confirmLabel='Confirmar',cancelLabel='Cancelar'){
 return independentDialog(`<h2>${safe(title)}</h2><p class="modal-intro modal-alert-copy">${escapeHtmlText(toModalMessage(message))}</p>`,[{label:cancelLabel,value:false,secondary:true},{label:confirmLabel,value:true}]);
}
function alertModal(message,title='Aviso',buttonLabel='Entendi'){
 return independentDialog(`<h2>${safe(title)}</h2><div class="notice modal-alert-copy">${escapeHtmlText(toModalMessage(message))}</div>`,[{label:buttonLabel,value:true}]);
}
window.campanellaConfirm=confirmModal;
window.campanellaAlert=alertModal;
function heading(eyebrow,title,sub,action=''){return `<header class="page-head"><div class="page-head-main">${eyebrow?`<div class="eyebrow">${eyebrow}</div>`:''}<h1>${title}</h1>${sub?`<p class="leadline">${sub}</p>`:''}</div>${action?`<div class="page-head-actions">${action}</div>`:''}</header>`;}
const card=(title,body,extra='')=>`<section class="panel">${title||extra?`<div class="panel-head">${title?`<h2>${title}</h2>`:'<div></div>'}${extra}</div>`:''}${body}</section>`;
const empty=text=>`<div class="empty"><span class="empty-symbol">○</span><span>${safe(text)}</span></div>`;
const row=(columns)=>`<tr>${columns.map(c=>`<td>${c}</td>`).join('')}</tr>`;
function table(headers,rows,placeholder='Nenhum registro encontrado'){return `<div class="table-wrap">${rows.length?`<table class="data-table"><thead><tr>${headers.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`:empty(placeholder)}</div>`;}
function adminName(id){
 if(!id)return '';
 const admins=resolveSchoolAdminsList();
 const adm=admins.find(a=>a.user_id===id||a.id===id);
 if(adm?.full_name||adm?.name)return adm.full_name||adm.name;
 const prof=(db.profiles||[]).find(p=>p.id===id);
 if(prof?.full_name)return prof.full_name;
 if(id===ui.user?.id)return ui.user?.user_metadata?.full_name||ui.user?.email?.split('@')[0]||'Administrador';
 return '';
}
function interviewerName(id){
 if(!id)return '—';
 const aName=adminName(id);
 if(aName)return aName;
 const t=lookup('teachers',id);
 if(t?.name)return t.name;
 return '—';
}
function interviewerOptions(selectedId=''){
 const admins=resolveSchoolAdminsList();
 const activeTeachers=(db.teachers||[]).filter(t=>t.active!==false);
 let html='';
 if(admins.length){
  html+=`<optgroup label="Administradores">`;
  html+=admins.map(a=>`<option value="${safe(a.user_id)}" ${String(a.user_id)===String(selectedId)?'selected':''}>${safe(a.full_name||a.name||a.email)}${a.is_super?' (Super)':''}</option>`).join('');
  html+=`</optgroup>`;
 }
 if(activeTeachers.length){
  html+=`<optgroup label="Professores">`;
  html+=activeTeachers.map(t=>`<option value="${safe(t.id)}" ${String(t.id)===String(selectedId)?'selected':''}>${safe(t.name)}</option>`).join('');
  html+=`</optgroup>`;
 }
 if(selectedId && !admins.some(a=>String(a.user_id)===String(selectedId)) && !activeTeachers.some(t=>String(t.id)===String(selectedId))){
  const otherName=interviewerName(selectedId);
  html=`<option value="${safe(selectedId)}" selected>${safe(otherName)}</option>`+html;
 }
 return html;
}
const crm=createCRM({sb,db,ui,save,refresh,showModal,closeModal,toast,errors,lookup,ficheCreatedPopup,createInterviewInviteLink,startBusy,finishBusy,isBusy:()=>appBusy,saveInterview,getCalendar:()=>calendar,resolveSchoolAdminsList,canAdmin});
const calendar=createCalendar({sb,ui,db,safe,dateBR,today,showModal,closeModal,toast,refresh,render,initialize,authWrap,lookup,canAdmin,iconSvg:(name,size)=>ico(name,size),openLead:(id)=>{closeModal();ui.page='leads';render();crm.openLead(id);}});
initWeeklyPicker();
// SVGs internos: nao dependem de fontes de icones ou CDNs adicionais.
const ICONS={
 dashboard:'<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6h-5v6H4a1 1 0 0 1-1-1v-9.5Z"/>',
 leads:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
 interviews:'<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3h6m-6 7h6m-6 4h6m-6 4h3"/>',
 students:'<path d="m2 10 10-6 10 6-10 6-10-6Z"/><path d="M6 12v5c3 3 9 3 12 0v-5M22 10v6"/>',
 directory:'<circle cx="9" cy="7.5" r="3.5"/><path d="M2.5 20v-1.5A5.5 5.5 0 0 1 8 13h2a5.5 5.5 0 0 1 5.5 5.5V20"/><circle cx="17.5" cy="8.5" r="2.5"/><path d="M18.5 13.5a4.5 4.5 0 0 1 3.5 4.4V20"/>',
 teachers:'<rect x="4" y="4" width="16" height="12" rx="1"/><path d="M8 20h8m-4-4v4M8 9h8M8 12h5"/>',
 contracts:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 14h6m-3-2v4"/>',
 templates:'<path d="M6 3h11l4 4v14H6zM17 3v4h4M9 12h9m-9 4h9"/><path d="M3 7v14"/>',
 packages:'<path d="M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>',
 settings:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.7l-1.5 1.5a1.6 1.6 0 0 0-1.7-.3l-1.3.5-.5 2h-2.2l-.5-2-1.3-.5a1.6 1.6 0 0 0-1.7.3l-1.5-1.5a1.6 1.6 0 0 0 .3-1.7l-.5-1.3-2-.5v-2.2l2-.5.5-1.3a1.6 1.6 0 0 0-.3-1.7l1.5-1.5a1.6 1.6 0 0 0 1.7.3l1.3-.5.5-2h2.2l.5 2 1.3.5a1.6 1.6 0 0 0 1.7-.3l1.5 1.5a1.6 1.6 0 0 0-.3 1.7l.5 1.3 2 .5v2.2l-2 .5z"/>',
 school:'<path d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-7h6v7M9 10h.01M15 10h.01"/>',
 licenses:'<circle cx="9" cy="15" r="4"/><path d="M12 12 21 3l1 4-3 1-1 3-3 1"/>',
 profile:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
 chevron:'<path d="m6 9 6 6 6-6"/>',
 chevronRight:'<path d="m9 6 6 6-6 6"/>',
 check:'<path d="m5 12 4 4L19 6"/>',
 logout:'<path d="M10 17l5-5-5-5m5 5H3M12 3h8v18h-8"/>',
 plus:'<path d="M12 5v14M5 12h14"/>',
 arrow:'<path d="M5 12h14m-7-7 7 7-7 7"/>',
 lock:'<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
 trash:'<path d="M3 6h18m-2 0-1 15H6L5 6m3 0V3h8v3m-6 4v7m4-7v7"/>',
 restore:'<path d="M3 12a9 9 0 1 0 3-6m-3-3v6h6"/>',
 calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
 edit:'<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
 eye:'<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
 dots:'<circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/>',
 clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
 key:'<circle cx="8" cy="15" r="4"/><path d="m11 12 10-10m-4 0h4v4m-5 2 2 2"/>',
 help:'<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.9.4-1 1.1-1 1.7"/><circle cx="12" cy="17" r="0.6" fill="currentColor"/>',
 bell:'<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
 filter:'<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
 sun:'<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>',
 moon:'<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
 monitor:'<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
 sidebarCollapse:'<path d="M19 12H5m6-6-6 6 6 6"/>',
 sidebarExpand:'<path d="M5 12h14m-6-6 6 6-6 6"/>'
};
function ico(name,size=18){return `<svg class="camp-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]||ICONS.school}</svg>`;}
function getThemeMode(){return 'light';}
function resolveTheme(){return 'light';}
function currentTheme(){return 'light';}
function themeSelectorMarkup(){return '';}
function themeToggleMarkup(){return '';}
function applyTheme(){
 try{localStorage.setItem('campanella:theme','light');}catch(e){}
 document.documentElement.setAttribute('data-theme','light');
 document.documentElement.setAttribute('data-theme-mode','light');
 document.documentElement.style.colorScheme='light';
}
if(typeof window!=='undefined'){
 window.toggleTheme=()=>applyTheme();
 window.setThemeMode=()=>applyTheme();
 window.themeToggleMarkup=themeToggleMarkup;
 window.themeSelectorMarkup=themeSelectorMarkup;
 window.currentTheme=currentTheme;
 window.getThemeMode=getThemeMode;
 window.applyTheme=applyTheme;
}
const onboarding=typeof createOnboarding==='function'?createOnboarding({db,ui,sb,calendar,canAdmin,render,refresh,safe,ico,today,dateBR,cpfValid,amountWords,confirm:confirmModal,toast}):null;
const navGroups=[
 ['Início',[['dashboard','dashboard','Visão geral']]],
 ['Relacionamento',[['leads','leads','CRM · Leads'],['interviews','interviews','Fichas iniciais']]],
 ['Alunos',[['directory','directory','Alunos'],['students','students','Matrículas']]],
 ['Equipe e ensino',[['teachers','teachers','Professores'],['calendar','calendar','Calendário de aulas']]],
 ['Serviços e contratos',[['packages','packages','Pacotes'],['contracts','contracts','Contratos'],['templates','templates','Modelos de contratos']]]
];
const navGroupIcons={
 'inicio':'dashboard',
 'relacionamento':'leads',
 'alunos':'directory',
 'equipe-e-ensino':'calendar',
 'servicos-e-contratos':'contracts',
 'configuracoes':'settings',
 'administracao-geral':'licenses'
};
const nav=navGroups.flatMap(g=>g[1]);
const displayName=()=>ui.user?.user_metadata?.full_name?.trim()||ui.user?.email?.split('@')[0]||'Minha conta';
const avatarInitials=()=>displayName().split(/\s+/).slice(0,2).map(x=>x.charAt(0)).join('').toUpperCase();
function myTeacherInActiveSchool(){const email=ui.user?.email?.trim().toLowerCase();if(!email)return null;return (db.teachers||[]).find(t=>t.active!==false&&t.email?.trim().toLowerCase()===email)||(ui.teacherAccess||[]).find(a=>a.school_id===ui.schoolId)||null;}
function schoolPickerMenu(){
 const cur=currentSchool();
 return `<details class="school-picker-popover"><summary class="school-picker-trigger" title="Alternar escola"><span>${safe(cur.name||'Selecionar escola')}</span>${ico('chevron',13)}</summary><div class="school-picker-dropdown" role="group" aria-label="Selecionar escola"><div class="account-dropdown-title">Unidades vinculadas</div>${ui.schools.map(s=>`<button class="account-option ${ui.schoolId===s.id?'is-selected':''}" data-action="selectSchool" data-id="${safe(s.id)}"><span class="account-option-icon">${ico('school',15)}</span><span class="account-option-label">${safe(s.name)}${s.deletion_requested_at?'<small>Exclusão agendada</small>':''}</span>${ui.schoolId===s.id?ico('check',14):''}</button>`).join('')||'<p class="account-hint">Nenhuma escola cadastrada.</p>'}<div class="account-divider"></div><button class="account-option account-create" data-action="showActivation">${ico('plus',15)}<span>Ativar outra escola</span></button><button class="account-option" data-action="navigate" data-page="schools">${ico('school',15)}<span>Ver todas as escolas</span></button></div></details>`;
}
function notificationBellMarkup(){
 const openLeads=(db.leads||[]).filter(l=>l.crm_outcome==='open'&&l.status!=='convertido').length;
 const pendingContracts=(db.contracts||[]).filter(c=>['sent','pre_enrolled','ready_manual'].includes(c.status)).length;
 const count=openLeads+pendingContracts;
 return `<button type="button" class="topbar-bell-btn" data-action="navigate" data-page="${openLeads?'leads':'contracts'}" title="${count} pendência(s) em andamento" aria-label="Notificações e pendências">${ico('bell',17)}${count>0?`<span class="topbar-bell-badge">${count>99?'99+':count}</span>`:''}</button>`;
}
function accountMenu(){return `<details class="account-popover"><summary class="account-trigger"><span class="account-greeting">OLÁ, ${safe(displayName().toUpperCase())}!</span><span class="account-avatar">${safe(avatarInitials())}</span><span class="account-person"><b>${safe(displayName())}</b><small>${safe(ui.user?.email||'')}</small></span>${ico('chevron',13)}</summary><div class="account-dropdown" role="group" aria-label="Menu de conta"><div class="account-dropdown-top"><span class="account-avatar">${safe(avatarInitials())}</span><div><b>${safe(displayName())}</b><small>${safe(ui.user?.email||'')}</small></div></div><div class="account-dropdown-title">Alternar escola</div>${ui.schools.map(s=>`<button class="account-option" data-action="selectSchool" data-id="${safe(s.id)}"><span class="account-option-icon">${ico('school',16)}</span><span class="account-option-label">${safe(s.name)}${s.deletion_requested_at?'<small>Exclusão agendada</small>':''}</span>${ui.schoolId===s.id?ico('check',15):''}</button>`).join('')||'<p class="account-hint">Nenhuma escola cadastrada.</p>'}<button class="account-option account-create" data-action="showActivation">${ico('plus',16)}<span>Ativar outra escola</span></button><div class="account-divider"></div><button class="account-option" data-action="navigate" data-page="profile">${ico('profile',16)}<span>Meu perfil</span></button>${ui.schoolId?`<button class="account-option" data-action="navigate" data-page="settings">${ico('settings',16)}<span>Configurações da escola</span></button>`:''}${ui.schoolId&&myTeacherInActiveSchool()?`<button class="account-option" data-action="switchToTeacherMode">${ico('calendar',16)}<span>Modo professor (Minha agenda)</span></button>`:''}<button class="account-option" data-action="navigate" data-page="schools">${ico('school',16)}<span>Minhas escolas</span></button>${ui.isPlatformAdmin?`<button class="account-option" data-action="navigate" data-page="licenses">${ico('licenses',16)}<span>Administração geral</span></button>`:''}<div class="account-divider"></div><button class="account-option account-logout" data-action="logout">${ico('logout',16)}<span>Sair da conta</span></button></div></details>`;}
function brandMarkup(isSidebar=true){
 const horiz=isSidebar?'./assets/img/logo-horizontal-white.png':'./assets/img/logo-horizontal-color.png';
 const icon=isSidebar?'./assets/img/logo-icon-white.png':'./assets/img/logo-icon-color.png';
 return `<div class="brand" aria-label="Campanella"><img class="brand-logo brand-logo-horizontal brand-logo-light" src="${horiz}" alt="Campanella">${isSidebar?`<img class="brand-logo brand-logo-icon brand-logo-light" src="${icon}" alt="Campanella">`:''}</div>`;
}
if(typeof window!=='undefined')window.brandMarkup=brandMarkup;
function getNavGroupSlug(title){
 return title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-');
}
function getActiveNavGroupSlug(){
 for(const [title,links] of navGroups){
  if(links.some(([key])=>key===ui.page))return getNavGroupSlug(title);
 }
 if(ui.page==='student-profile')return 'alunos';
 if(ui.page==='settings'||ui.page.startsWith('settings-'))return 'configuracoes';
 if(ui.page==='licenses')return 'administracao-geral';
 return 'inicio';
}
function initNavGroupsState(){
 try{
  const saved=localStorage.getItem('campanella:nav-groups-expanded');
  if(saved){
   const parsed=JSON.parse(saved);
   if(Array.isArray(parsed))return new Set(parsed);
  }
 }catch(e){}
 const active=getActiveNavGroupSlug();
 return new Set(active&&active!=='inicio'?[active]:['relacionamento']);
}
function ensureActiveNavGroupOpen(){
 if(!ui.expandedNavGroups)ui.expandedNavGroups=initNavGroupsState();
 const activeSlug=getActiveNavGroupSlug();
 if(activeSlug&&activeSlug!=='inicio'&&!ui.expandedNavGroups.has(activeSlug)){
  ui.expandedNavGroups.add(activeSlug);
  try{localStorage.setItem('campanella:nav-groups-expanded',JSON.stringify(Array.from(ui.expandedNavGroups)));}catch(e){}
 }
}
function isNavGroupOpen(groupId){
 if(!ui.expandedNavGroups)ui.expandedNavGroups=initNavGroupsState();
 return ui.expandedNavGroups.has(groupId);
}
function toggleNavGroup(groupId, e){
 if(!ui.expandedNavGroups)ui.expandedNavGroups=initNavGroupsState();
 const isArrowClick=Boolean(e?.target?.closest?.('.nav-group-arrow'));
 if(groupId==='alunos'&&!isArrowClick){
  ui.expandedNavGroups.add('alunos');
  try{localStorage.setItem('campanella:nav-groups-expanded',JSON.stringify(Array.from(ui.expandedNavGroups)));}catch(_){}
  if(ui.sidebarCollapsed){
   ui.sidebarCollapsed=false;
   try{localStorage.setItem('campanella:sidebar-collapsed','false');}catch(_){}
  }
  ui.page='directory';
  ui.studentTab='active';
  ui.search='';
  return render();
 }
 if(ui.sidebarCollapsed){
  ui.sidebarCollapsed=false;
  try{localStorage.setItem('campanella:sidebar-collapsed','false');}catch(e){}
  ui.expandedNavGroups.add(groupId);
  try{localStorage.setItem('campanella:nav-groups-expanded',JSON.stringify(Array.from(ui.expandedNavGroups)));}catch(e){}
  render();
  return;
 }
 const willOpen=!ui.expandedNavGroups.has(groupId);
 if(willOpen){
  ui.expandedNavGroups.add(groupId);
 }else{
  ui.expandedNavGroups.delete(groupId);
 }
 try{localStorage.setItem('campanella:nav-groups-expanded',JSON.stringify(Array.from(ui.expandedNavGroups)));}catch(e){}
 const section=document.querySelector(`.nav-section[data-group="${groupId}"]`);
 if(section){
  const btn=section.querySelector('.nav-group-btn');
  const navEl=section.querySelector('.nav');
  if(btn){
   btn.classList.toggle('is-open',willOpen);
   btn.classList.toggle('is-collapsed',!willOpen);
   btn.setAttribute('aria-expanded',willOpen?'true':'false');
  }
  if(navEl){
   navEl.classList.toggle('is-open',willOpen);
   navEl.classList.toggle('is-collapsed',!willOpen);
   if(willOpen){
    navEl.removeAttribute('hidden');
   }else{
    navEl.setAttribute('hidden','');
   }
  }
 }else{
  render();
 }
}
function toggleSidebar(){
 ui.sidebarCollapsed=!ui.sidebarCollapsed;
 try{localStorage.setItem('campanella:sidebar-collapsed',ui.sidebarCollapsed?'true':'false');}catch(e){}
 const shellEl=document.querySelector('.shell:not(.platform-shell)');
 const sidebarEl=document.querySelector('.sidebar');
 const isC=ui.sidebarCollapsed;
 if(shellEl&&sidebarEl){
  shellEl.classList.toggle('sidebar-collapsed',isC);
  sidebarEl.classList.toggle('collapsed',isC);
  sidebarEl.setAttribute('data-collapsed',isC?'true':'false');
  document.querySelectorAll('[data-action="toggleSidebar"]').forEach(btn=>{
   btn.title=isC?'Expandir menu':'Recuar menu';
   btn.setAttribute('aria-label',isC?'Expandir menu':'Recuar menu');
   btn.setAttribute('data-tooltip',isC?'Expandir':'Recuar');
   if(btn.classList.contains('sidebar-collapse-btn')){
    btn.innerHTML=`<span class="nav-ico">${ico(isC?'sidebarExpand':'sidebarCollapse',18)}</span><span class="sidebar-footer-label">${isC?'EXPANDIR':'RECUAR'}</span>`;
   }else{
    btn.innerHTML=ico(isC?'sidebarExpand':'sidebarCollapse',16);
   }
  });
 }else{
  render();
 }
}
function shell(){
 ensureActiveNavGroupOpen();
 const isC=!!ui.sidebarCollapsed;
 const activeName=ui.page==='student-profile'?'Perfil do aluno':ui.page==='schools'?'Minhas escolas':ui.page.startsWith('profile')?'Meu perfil':ui.page.startsWith('settings')?'Configurações da escola':nav.find(x=>x[0]===ui.page)?.[2]||'Visão geral';
 const crmOnly=isCurrentSchoolCrmOnly();
 const isSettingsActive=ui.page==='settings'||ui.page.startsWith('settings-');
 const isConfigOpen=isNavGroupOpen('configuracoes');
 const settingsLinks=[
  ['settings-identity','school','Dados da escola'],
  ['settings-admin','profile','Administradores'],
  ['settings-import','students','Importar alunos'],
  ['settings-license','key','Plano e licença']
 ];
 return `<div class="shell ${ui.page==='calendar'?'cal-admin-shell':''} ${isC?'sidebar-collapsed':''}"><aside class="sidebar ${isC?'collapsed':''}" data-collapsed="${isC?'true':'false'}"><div class="sidebar-brand-row">${brandMarkup(true)}</div><div class="sidebar-menu">${navGroups.map(([title,links])=>{
  const groupSlug=getNavGroupSlug(title);
  if(groupSlug==='inicio'){
   const isDash=ui.page==='dashboard';
   return `<section class="nav-section nav-section-direct ${isDash?'has-active':''}" data-group="inicio"><button type="button" class="nav-btn nav-top-direct ${isDash?'active':''}" data-action="navigate" data-page="dashboard" title="Visão geral" data-tooltip="Visão geral"><span class="nav-top-dot" aria-hidden="true"></span><span class="nav-ico">${ico('dashboard',18)}</span><span>Visão geral</span></button></section>`;
  }
  const isOpen=isNavGroupOpen(groupSlug);
  const hasActive=links.some(([k])=>k===ui.page)||(groupSlug==='alunos'&&ui.page==='student-profile');
  const groupIcon=navGroupIcons[groupSlug]||'school';
  return `<section class="nav-section ${hasActive?'has-active':''}" data-group="${groupSlug}"><button type="button" data-action="toggleNavGroup" data-group="${groupSlug}" aria-expanded="${isOpen}" data-tooltip="${title}" class="${isOpen?'is-open':'is-collapsed'} ${hasActive?'is-active-group':''} nav-group-btn nav-group">${title} <span class="nav-group-dot" aria-hidden="true"></span><span class="nav-group-ico">${ico(groupIcon,18)}</span><span class="nav-group-arrow">${ico('chevronRight',13)}</span></button><nav class="nav ${isOpen?'is-open':'is-collapsed'}" ${isOpen?'':'hidden'}>${links.map(([key,iconName,label])=>{
   const isLocked=crmOnly&&MANAGEMENT_PAGES.includes(key);
   const isSubActive=ui.page===key||(key==='directory'&&ui.page==='student-profile');
   return `<button class="nav-btn ${isSubActive?'active':''} ${isLocked?'is-crm-locked':''}" data-action="navigate" data-page="${key}" title="${label}" data-tooltip="${label}"><span class="nav-sub-dot" aria-hidden="true"></span><span class="nav-ico">${ico(iconName,16)}</span><span>${label}</span>${isLocked?`<span class="nav-upgrade-pill">${ico('lock',10)} Upgrade</span>`:''}</button>`;
  }).join('')}</nav></section>`;
 }).join('')}<section class="nav-section ${isSettingsActive?'has-active':''}" data-group="configuracoes"><button type="button" data-action="toggleNavGroup" data-group="configuracoes" aria-expanded="${isConfigOpen}" data-tooltip="Configurações" class="${isConfigOpen?'is-open':'is-collapsed'} ${isSettingsActive?'is-active-group':''} nav-group-btn nav-group">Configurações <span class="nav-group-dot" aria-hidden="true"></span><span class="nav-group-ico">${ico('settings',18)}</span><span class="nav-group-arrow">${ico('chevronRight',13)}</span></button><nav class="nav ${isConfigOpen?'is-open':'is-collapsed'}" ${isConfigOpen?'':'hidden'}>${settingsLinks.map(([key,iconName,label])=>`<button class="nav-btn ${ui.page===key||(key==='settings-identity'&&ui.page==='settings')?'active':''}" data-action="navigate" data-page="${key}" title="${label}" data-tooltip="${label}"><span class="nav-sub-dot" aria-hidden="true"></span><span class="nav-ico">${ico(iconName,16)}</span><span>${label}</span></button>`).join('')}</nav></section>${ui.isPlatformAdmin?`<section class="nav-section ${ui.page==='licenses'?'has-active':''}" data-group="administracao-geral"><button type="button" data-action="toggleNavGroup" data-group="administracao-geral" aria-expanded="${isNavGroupOpen('administracao-geral')}" data-tooltip="Administração Geral" class="${isNavGroupOpen('administracao-geral')?'is-open':'is-collapsed'} ${ui.page==='licenses'?'is-active-group':''} nav-group-btn nav-group">Administração Geral <span class="nav-group-dot" aria-hidden="true"></span><span class="nav-group-ico">${ico('licenses',18)}</span><span class="nav-group-arrow">${ico('chevronRight',13)}</span></button><nav class="nav ${isNavGroupOpen('administracao-geral')?'is-open':'is-collapsed'}" ${isNavGroupOpen('administracao-geral')?'':'hidden'}><button class="nav-btn ${ui.page==='licenses'?'active':''}" data-action="navigate" data-page="licenses" title="Planos & Licenças" data-tooltip="Planos & Licenças"><span class="nav-sub-dot" aria-hidden="true"></span><span class="nav-ico">${ico('licenses',16)}</span><span>Planos & Licenças</span></button></nav></section>`:''}</div><div class="sidebar-bottom"><a class="sidebar-footer-btn sidebar-help-btn" href="./ajuda-contratos.html" target="_blank" rel="noopener" title="Central de Ajuda" data-tooltip="Ajuda"><span class="nav-ico">${ico('help',18)}</span><span class="sidebar-footer-label">AJUDA</span></a><div class="sidebar-bottom-divider"></div><button type="button" class="sidebar-collapse-btn sidebar-footer-btn" data-action="toggleSidebar" title="${isC?'Expandir menu':'Recuar menu'}" aria-label="${isC?'Expandir menu':'Recuar menu'}" data-tooltip="${isC?'Expandir':'Recuar'}"><span class="nav-ico">${ico(isC?'sidebarExpand':'sidebarCollapse',18)}</span><span class="sidebar-footer-label">${isC?'EXPANDIR':'RECUAR'}</span></button></div></aside>${ui.page==='calendar'?calendar.adminNav():''}<div class="workspace"><div class="topbar"><div class="topbar-left"><button type="button" class="topbar-toggle-btn" data-action="toggleSidebar" title="${isC?'Expandir menu':'Recuar menu'}" aria-label="${isC?'Expandir menu':'Recuar menu'}">${ico(isC?'sidebarExpand':'sidebarCollapse',16)}</button><span class="subtle">${safe(currentSchool().name)} <b>/ ${safe(activeName)}</b></span></div><div class="topbar-right">${schoolPickerMenu()}${notificationBellMarkup()}${accountMenu()}</div></div><main class="content" id="pageContent"></main></div></div>`;
}
function currentSchool(){return ui.schools.find(x=>x.id===ui.schoolId)||{};}
function roleName(role){if(role==='admin')return currentSchool().admin_user_id&&currentSchool().admin_user_id===ui.user?.id?'Administrador Super':'Administrador';return role==='teacher'?'Professor':'Sem acesso';}
function schoolLicense(id){return ui.licenses.find(l=>l.school_id===id)||null;}
function licenseSummary(l){
 if(!l)return '<span class="pill pill-void">Sem licença</span>';
 const limits=typeof schoolPlanLimits==='function'?schoolPlanLimits(l):{badgeClass:'pill-essencial',planName:'Essencial'};
 const planBadge=`<span class="pill ${limits.badgeClass}">${limits.planName}</span>`;
 if(l.suspended_at)return `${planBadge} <span class="pill pill-void">Suspensa</span>`;
 if(l.expires_on&&l.expires_on<today())return `${planBadge} <span class="pill pill-void">Vencida</span>`;
 return `${planBadge} <span class="pill pill-signed">${l.kind==='cortesia'?'Cortesia':'Ativa'}</span>`;
}
function fullSchoolStatus(s){
 if(s?.deletion_requested_at)return '<span class="pill pill-void">Exclusão agendada</span>';
 return licenseSummary(schoolLicense(s?.id));
}

function licenseExpiration(l){return !l?'Não definida':l.expires_on?dateBR(l.expires_on):'Sem vencimento';}
function noSchoolPage(){return authWrap(`<div class="eyebrow">Primeiro acesso</div><h2>Ative sua escola</h2><p class="muted">Sua conta está pronta. Informe a chave de ativação fornecida pelo Campanella. Cada chave cadastra uma única escola.</p>${activationForm()}<button class="auth-text-action" data-action="logout">Sair da conta</button>`);}
async function loadSchools(preferred){
 const {data:memberships,error:me}=await sb.from('school_members').select('school_id,role').eq('user_id',ui.user.id);
 if(me)throw me;
 const schoolIds=[...new Set((memberships||[]).map(m=>m.school_id))];
 const {data:schools,error:se}=schoolIds.length?await sb.from('schools').select('id,name,admin_user_id,created_at,contact_email,contact_phone,address,cnpj,deletion_requested_at,deletion_due_at,deletion_started_at').in('id',schoolIds).order('name'):{data:[],error:null};
 if(se)throw se;
 ui.schools=(schools||[]).filter(s=>s.admin_user_id===ui.user.id||(memberships||[]).some(m=>m.school_id===s.id&&m.role==='admin'));
 ui.memberships=(memberships||[]).filter(m=>ui.schools.some(s=>s.id===m.school_id));
 const {data:licenses,error:le}=ui.schools.length?await sb.from('school_licenses').select('*').in('school_id',ui.schools.map(x=>x.id)):{data:[],error:null};
 if(le)throw le;ui.licenses=licenses||[];
 const saved=preferred||localStorage.getItem('campanella:escola:'+ui.user.id);
 const chosen=ui.schools.find(x=>x.id===saved)||ui.schools[0];
 ui.schoolId=chosen?.id||null;
 ui.role=ui.schoolId?'admin':null;ui.schoolLicense=schoolLicense(ui.schoolId);
 if(ui.schoolLicense&&!ui.schoolLicense.suspended_at&&(!ui.schoolLicense.expires_on||new Date(ui.schoolLicense.expires_on)>=new Date()))ui.licenseActive=true;
 if(!ui.schoolId){ui.licenseActive=false;ui.licenseChecking=false;for(const k of Object.keys(db))db[k]=[];if(ui.isPlatformAdmin)ui.page='licenses';}
 if(ui.schoolId)localStorage.setItem('campanella:escola:'+ui.user.id,ui.schoolId);
}
async function switchSchool(id){
 if(!ui.schools.some(s=>s.id===id))throw new Error('Você não tem acesso a esta escola.');
 closeModal();refreshVersion++;ui.schoolId=id;ui.role='admin';ui.schoolLicense=schoolLicense(id);
 localStorage.setItem('campanella:escola:'+ui.user.id,id);
 ui.page='dashboard';ui.search='';ui.expiry='all';ui.leadStatus='all';ui.contractStatus='all';ui.interviewStatus='all';
 ui.studentId=null;
 if(calendar?.clearStudentState)calendar.clearStudentState();
 for(const k of Object.keys(db))db[k]=[];
 await refresh();
}

function login(){
 return `<div class="login-wrap">`+
  `<aside class="login-art">`+
   `<div class="login-art-top">${brandMarkup(true)}</div>`+
   `<div class="login-art-body">`+
    `<h1 class="login-hero-title">Uma escola mais organizada. <span class="login-hero-accent">Uma experiência mais humana.</span></h1>`+
    `<p class="login-hero-desc">Centralize captação de leads, entrevistas iniciais, agendamentos, matrículas e contratos em um só lugar.</p>`+
    `<div class="login-features">`+
     `<div class="login-feature-item">`+
      `<div class="login-feature-icon">${ico('leads',18)}</div>`+
      `<div class="login-feature-text"><strong>CRM & Captação</strong><span>Pipeline visual de leads, histórico e conversão ágil.</span></div>`+
     `</div>`+
     `<div class="login-feature-item">`+
      `<div class="login-feature-icon">${ico('calendar',18)}</div>`+
      `<div class="login-feature-text"><strong>Agenda Inteligente</strong><span>Grade de professores, bloqueios e reagendamento seguro.</span></div>`+
     `</div>`+
     `<div class="login-feature-item">`+
      `<div class="login-feature-icon">${ico('contracts',18)}</div>`+
      `<div class="login-feature-text"><strong>Contratos & Gestão</strong><span>Modelos digitais, multi-escolas e controle de licenças.</span></div>`+
     `</div>`+
    `</div>`+
   `</div>`+
   `<div class="login-art-footer"><span>© Campanella · Gestão Escolar</span><span class="login-art-pill">v8.11.0</span></div>`+
  `</aside>`+
  `<main class="login-area">`+
   `<div class="login-header-controls">${themeSelectorMarkup()}</div>`+
   `<div class="login-card">`+
    `<div class="login-card-badge">${ico('lock',13)} <span>ACESSO DA EQUIPE</span></div>`+
    `<h2 class="login-card-title">Bem-vindo de volta</h2>`+
    `<p class="login-card-subtitle">Entre com seu e-mail e senha cadastrados.</p>`+
    `${ui.emailConfirmCallback?'<div class="inline-note" role="status" style="margin-bottom:14px">E-mail confirmado com sucesso! Digite seu e-mail e senha para entrar.</div>':''}`+
    `<form id="loginForm" class="login-form">`+
     `<label class="field"><span class="field-label">E-mail</span><div class="input-wrap"><span class="input-icon">${ico('profile',16)}</span><input name="email" type="email" placeholder="seu@email.com" autocomplete="email" required></div></label>`+
     `<label class="field"><span class="field-label">Senha</span><div class="input-wrap"><span class="input-icon">${ico('key',16)}</span><input name="password" type="password" placeholder="••••••••" autocomplete="current-password" required></div></label>`+
     `<button class="btn btn-login" type="submit"><span>Entrar no painel</span> ${ico('arrow',18)}</button>`+
    `</form>`+
    `<div class="login-links">`+
     `<button type="button" class="auth-link" data-action="showForgotPassword">Esqueci minha senha</button>`+
     `<button type="button" class="auth-link" data-action="showSignup">Criar conta de administrador</button>`+
    `</div>`+
    `<div class="login-card-footer"><p>${ico('school',14)} O cadastro é gratuito. Cada escola requer uma chave de ativação própria.</p></div>`+
   `</div>`+
  `</main>`+
 `</div>`;
}

function signupPage(){return authWrap(`<div class="eyebrow">Nova conta</div><h2>Cadastre-se no Campanella</h2><p class="muted">A conta é pessoal e poderá administrar várias escolas. Para criar cada escola você precisará de uma chave própria.</p><form id="signupForm" class="auth-form">${input('Seu nome completo','name','','text')}${input('E-mail','email','','email')}${input('Senha (mínimo 8 caracteres)','password','','password')}${input('Confirme a senha','password_confirm','','password')}<button class="btn">Criar conta →</button></form><button type="button" class="auth-text-action" data-action="backLogin">Já tenho conta · entrar</button>`);}
function signupSuccessPage(){return authWrap(`<div class="eyebrow">Conta cadastrada</div><h2>Confirme seu e-mail</h2><p class="muted">Enviamos um link de confirmação, caso o cadastro tenha sido aceito. Após confirmar, entre normalmente e informe sua chave de ativação.</p><button type="button" class="btn" data-action="backLogin">Voltar ao login</button>`);}
function activationForm(){return `<form id="activationForm" class="auth-form"><label class="field"><span>Código de ativação da escola</span><input type="text" name="key" placeholder="CAMP-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX" autocomplete="off" spellcheck="false" required></label><p class="form-note">A chave deve ter sido emitida para o mesmo e-mail desta conta. Só pode ser utilizada uma vez.</p><button class="btn">Ativar escola →</button></form>`;}
function platformOnlyShell(){return `<div class="shell platform-shell"><aside class="sidebar">${brandMarkup(true)}<div class="sidebar-menu"><section class="nav-section"><div class="nav-group">Plataforma</div><nav class="nav"><button class="nav-btn ${ui.page==='licenses'?'active':''}" data-action="navigate" data-page="licenses">${ico('licenses',18)} <span>Gestão de escolas</span></button>${ui.schools.length?`<button class="nav-btn" data-action="selectSchool" data-id="${safe(ui.schoolId||ui.schools[0].id)}">${ico('arrow',18)} <span>Voltar à minha escola</span></button>`:''}</nav></section></div><div class="sidebar-bottom">${accountMenu()}</div></aside><div class="workspace"><div class="topbar"><span class="subtle">Campanella <b> / ${ui.page.startsWith('profile')?'Meu perfil':'Administração da plataforma'}</b></span><div class="topbar-right">${themeToggleMarkup()}<span class="topbar-chip">${ico('lock',14)} Acesso exclusivo</span></div></div><main class="content" id="pageContent"></main></div></div>`;}
async function loadPlatformData(){
 if(!ui.isPlatformAdmin)return;
 const [schools,profiles,licenses,keys,events,renewals]=await Promise.all([
  sb.from('schools').select('id,name,admin_user_id,created_at,contact_email,contact_phone,address,cnpj,deletion_requested_at,deletion_due_at,deletion_started_at').order('created_at',{ascending:false}),
  sb.from('profiles').select('id,email'),sb.from('school_licenses').select('*'),
  sb.from('license_keys').select('id,recipient_name,recipient_email,school_name,kind,validity_mode,validity_days,expires_on,created_at,revoked_at,redeemed_at,redeemed_school_id,code_suffix,plan,extra_students_packs,extra_teachers').order('created_at',{ascending:false}).limit(300),
  sb.from('license_events').select('id,school_id,key_id,action,detail,created_at').order('created_at',{ascending:false}).limit(100),
  sb.from('school_renewal_keys').select('id,school_id,code_suffix,recipient_email,kind,validity_mode,validity_days,expires_on,created_at,revoked_at,redeemed_at,plan,extra_students_packs,extra_teachers').order('created_at',{ascending:false}).limit(300)
 ]);
 for(const result of [schools,profiles,licenses,keys,events,renewals])if(result.error)throw result.error;
 ui.platformSchools=schools.data||[];ui.platformProfiles=profiles.data||[];ui.licenses=licenses.data||[];ui.platformKeys=keys.data||[];ui.platformEvents=events.data||[];ui.platformRenewalKeys=renewals.data||[];
 ui.schoolLicense=schoolLicense(ui.schoolId);
}
async function reloadLicenseState(){
 if(!ui.schoolId){ui.licenseActive=false;return;}
 const [{data:license,error:licenseError},{data,error}]=await Promise.all([
  sb.from('school_licenses').select('*').eq('school_id',ui.schoolId).maybeSingle(),
  sb.rpc('has_active_school_license',{p_school:ui.schoolId})
 ]);
 if(licenseError)throw licenseError;ui.licenses=ui.licenses.filter(x=>x.school_id!==ui.schoolId);if(license)ui.licenses.push(license);
 if(error)throw error;
 ui.licenseActive=!!data;ui.schoolLicense=schoolLicense(ui.schoolId);ui.licenseChecking=false;
}
function licenseBlockView(){const pending=!!currentSchool().deletion_requested_at;return `${heading('Licenciamento',pending?'Escola em exclusão':'Acesso temporariamente suspenso',pending?'O prazo de 30 dias para restauração fica disponível nas configurações da escola.':'Esta escola não pode receber novas operações enquanto não houver uma licença válida.')}<section class="panel"><div class="panel-body license-locked"><h2>${pending?'Exclusão programada':ui.schoolLicense?.suspended_at?'Licença suspensa':'Licença vencida'}</h2><p>Escola: <strong>${safe(currentSchool().name)}</strong></p><p>Validade: <strong>${safe(licenseExpiration(ui.schoolLicense))}</strong></p><p>Entre em contato com o responsável pelo Campanella para renovar via Pix. Seus registros permanecem preservados.</p><button class="btn light" data-action="navigate" data-page="settings">Abrir configurações da escola</button></div></section>`;}
function passwordRecoveryRoute(){return new URLSearchParams(location.search).get('recuperar')==='1';}
function authIllustration(){
 return `<aside class="login-art">`+
  `<div class="login-art-top">${brandMarkup(true)}</div>`+
  `<div class="login-art-body">`+
   `<h1 class="login-hero-title">Seu acesso, <span class="login-hero-accent">com total segurança.</span></h1>`+
   `<p class="login-hero-desc">Ambiente protegido para recuperação de conta e administração das suas escolas.</p>`+
  `</div>`+
  `<div class="login-art-footer"><span>© Campanella · Gestão Escolar</span><span class="login-art-pill">v8.11.0</span></div>`+
 `</aside>`;
}
function authWrap(content){
 return `<div class="login-wrap">`+
  `${authIllustration()}`+
  `<main class="login-area">`+
   `<div class="login-header-controls">${themeSelectorMarkup()}</div>`+
   `<section class="login-card auth-card">${content}</section>`+
  `</main>`+
 `</div>`;
}
function forgotPasswordPage(message=''){return authWrap(`<div class="eyebrow">Recuperação de acesso</div><h2>Esqueceu sua senha?</h2><p class="muted">Informe o e-mail utilizado para entrar no Campanella. Enviaremos um link para cadastrar uma nova senha.</p>${message?`<div class="inline-note" role="status">${safe(message)}</div>`:''}<form id="forgotPasswordForm" class="auth-form">${input('E-mail da conta','email','','email')}<button class="btn" type="submit">Enviar link de recuperação →</button></form><button type="button" class="auth-text-action" data-action="backLogin">← Voltar ao login</button>`);}
function newPasswordPage(){return authWrap(`<div class="eyebrow">Nova senha</div><h2>Crie sua nova senha</h2><p class="muted">Digite uma senha com pelo menos 8 caracteres e confirme abaixo.</p><form id="newPasswordForm" class="auth-form">${input('Nova senha','password','','password')}${input('Confirmar senha','password_confirm','','password')}<button class="btn" type="submit">Salvar nova senha →</button></form><button type="button" class="auth-text-action" data-action="backLogin">← Voltar ao login</button>`);}

let currentAdminInviteToken='';
const cleanTokenValue=(raw)=>String(raw||'').split(/[#&?]/)[0].trim();
const PAGE_TO_SLUG={dashboard:'visao-geral',leads:'crm',interviews:'fichas',contracts:'contratos',students:'matriculas',directory:'alunos',teachers:'professores',calendar:'agenda',packages:'pacotes',templates:'modelos',settings:'configuracoes',licenses:'licencas',profile:'perfil',schools:'escolas'};
const SLUG_TO_PAGE=Object.fromEntries(Object.entries(PAGE_TO_SLUG).map(([k,v])=>[v,k]));
function syncPanelRoute(){
 if(typeof history==='undefined'||typeof location==='undefined'||!ui.user)return;
 const h=location.hash||'';
 if(h.startsWith('#portal/')||h.startsWith('#orcamento/')||h.startsWith('#pre-matricula/')||h.startsWith('#assinar/')||h.startsWith('#entrevista/')||h.startsWith('#professor/')||h.startsWith('#admin/'))return;
 let target='#/visao-geral';
 if(ui.page==='student-profile'&&ui.studentId){
  const pTab=calendar.getProfileTab?.()||'sobre';
  target=`#/aluno/${ui.studentId}${pTab&&pTab!=='sobre'?`?aba=${encodeURIComponent(pTab)}`:''}`;
 }
 else if(ui.page==='calendar'){
  const v9State=calendar.v9?.getState();
  if(v9State?.studentId){
   target=`#/agenda?aluno=${encodeURIComponent(v9State.studentId)}&v=${encodeURIComponent(v9State.mode||'month')}&d=${encodeURIComponent(v9State.selected||'')}`;
  }else{
   target='#/agenda';
  }
 }
 else if(PAGE_TO_SLUG[ui.page])target=`#/${PAGE_TO_SLUG[ui.page]}`;
 else if(ui.page)target=`#/${ui.page}`;
 if(location.hash!==target){
  try{history.replaceState({},'',location.pathname+location.search+target);}catch(e){}
 }
}
function applyPanelRouteFromHash(){
 if(typeof location==='undefined')return;
 const h=location.hash||'';
 if(!h.startsWith('#/'))return;
 const fullPath=h.slice(2).trim();
 if(!fullPath){
  ui.page='dashboard';
  ui.studentId=null;
  return;
 }
 const [path, queryString] = fullPath.split('?');
 const searchParams = new URLSearchParams(queryString || '');
 if(path.startsWith('aluno/')){
  const sid=path.slice(6).split(/[/?#]/)[0].trim();
  const aba=searchParams.get('aba');
  if(sid){
   const changedStudent=ui.studentId!==sid;
   ui.studentId=sid;
   ui.page='student-profile';
   if(aba&&['sobre','contratos','calendario','reports'].includes(aba))calendar.setProfileTab?.(aba);
   else if(changedStudent)calendar.setProfileTab?.('sobre');
  }
  return;
 }
 const mapped=SLUG_TO_PAGE[path]||path;
 if(['dashboard','leads','interviews','contracts','students','directory','teachers','calendar','packages','templates','settings','licenses','profile','schools'].includes(mapped)||mapped.startsWith('settings-')||mapped.startsWith('profile-')){
  if(mapped==='leads'&&ui.page!=='leads')crm.resetTab?.();
  ui.page=mapped;
  ui.studentId=null;
  if(mapped==='calendar'&&searchParams.get('aluno')){
   const alunoId=searchParams.get('aluno');
   const vMode=searchParams.get('v')||'month';
   const dDate=searchParams.get('d');
   calendar.v9?.setStudentMode(alunoId,{mode:vMode,date:dDate});
  }
 }else{
  // Rota desconhecida (D16): voltar com seguranca para visao geral
  ui.page='dashboard';
  ui.studentId=null;
 }
}
async function processPendingAdminInvite(){
 if(!ui.user)return;
 const token=cleanTokenValue(localStorage.getItem('campanella:v7:admin_convite'));
 if(token){
  try{
   const {data,error}=await sb.rpc('school_admin_accept_invite',{p_token:token});
   if(error)throw error;
   localStorage.removeItem('campanella:v7:admin_convite');
   localStorage.removeItem('campanella:v7:admin_signup_done');
   if(data?.school_id)localStorage.setItem('campanella:escola:'+ui.user.id,data.school_id);
   toast('Convite de administrador aceito com sucesso.');
   return;
  }catch(e){console.warn('Convite admin pendente:',e.message);}
 }
 try{
  const {data}=await sb.rpc('accept_my_pending_invites');
  if(Number(data?.admin_accepted)>0){
   localStorage.removeItem('campanella:v7:admin_convite');
   localStorage.removeItem('campanella:v7:admin_signup_done');
   toast('Acesso de administrador ativado.');
  }
 }catch(e){}
}
async function adminInviteLanding(rawToken,session,opts={}){
 const token=cleanTokenValue(rawToken||localStorage.getItem('campanella:v7:admin_convite'));
 currentAdminInviteToken=token;
 if(session?.user){
  ui.user=session.user;
  if(token){
   try{
    const {data,error}=await sb.rpc('school_admin_accept_invite',{p_token:token});
    if(error)throw error;
    localStorage.removeItem('campanella:v7:admin_convite');
    localStorage.removeItem('campanella:v7:admin_signup_done');
    if(data?.school_id)localStorage.setItem('campanella:escola:'+session.user.id,data.school_id);
    history.replaceState({},'',location.pathname);
    toast('Acesso administrativo ativado com sucesso.');
    return initialize();
   }catch(e){
    try{await sb.rpc('accept_my_pending_invites');}catch(_){}
    await loadSchools().catch(()=>{});
    if(ui.schools.length){
     localStorage.removeItem('campanella:v7:admin_convite');
     localStorage.removeItem('campanella:v7:admin_signup_done');
     history.replaceState({},'',location.pathname);
     toast('E-mail confirmado e acesso administrativo ativo.');
     return initialize();
    }
   }
  }
 }
 let preview=null;
 if(token){try{const {data}=await sb.rpc('school_admin_invite_preview',{p_token:token});preview=data;}catch(e){console.warn(e);}}
 const savedEmail=localStorage.getItem('campanella:v7:admin_email')||localStorage.getItem('campanella:v7:admin_signup_done')||'';
 if(!preview){
  if(opts?.emailConfirmed||savedEmail){
   $('#app').innerHTML=authWrap(`<div class="eyebrow">E-mail confirmado</div><h2>Acesse como administrador</h2><p class="muted">Seu e-mail foi confirmado. Digite sua senha abaixo para entrar no painel da escola.</p><form id="adminInviteLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(savedEmail)}" required></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn" type="submit">Entrar no painel →</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Ir ao login principal</button>`);
   return;
  }
  $('#app').innerHTML=authWrap(`<h2>Convite indisponível</h2><p class="muted">O link expirou, foi revogado ou já foi utilizado. Caso já tenha confirmado seu e-mail, entre abaixo:</p><form id="adminInviteLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" required></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn" type="submit">Entrar no painel</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Ir ao login</button>`);
  return;
 }
 localStorage.setItem('campanella:v7:admin_convite',token);
 if(preview.email)localStorage.setItem('campanella:v7:admin_email',preview.email);
 if(session?.user){
  $('#app').innerHTML=authWrap(`<h2>Convite para ${safe(preview.full_name)}</h2><p class="muted">Este convite foi enviado para <strong>${safe(preview.email)}</strong>, mas você está conectado como <strong>${safe(session.user.email||'')}</strong>.</p><button class="btn" data-action="adminSwitchInviteAccount">Entrar com outro e-mail</button>`);
  return;
 }
 const confirmedHint=!!(opts?.emailConfirmed||preview.email_confirmed||preview.account_exists||preview.already_accepted||localStorage.getItem('campanella:v7:admin_signup_done')?.toLowerCase()===String(preview.email||'').toLowerCase());
 const roleBadge=preview.also_teacher?'Administrador e Professor':'Administrador';
 const loginMarkup=`<form id="adminInviteLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(preview.email)}" readonly></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn ${confirmedHint?'':'light'}" type="submit">Entrar e ativar acesso</button></form>`;
 const signupMarkup=`<form id="adminInviteSignup" class="auth-form"><label class="field"><span>Nome</span><input name="full_name" type="text" value="${safe(preview.full_name)}" required></label><label class="field"><span>E-mail convidado</span><input name="email" type="email" value="${safe(preview.email)}" readonly required></label><label class="field"><span>Senha (mínimo 8 caracteres)</span><input name="password" type="password" minlength="8" required autocomplete="new-password"></label><label class="field"><span>Confirme a senha</span><input name="confirm" type="password" minlength="8" required></label><button class="btn ${confirmedHint?'light':''}" type="submit">Criar conta e aceitar convite</button></form>`;
 $('#app').innerHTML=authWrap(confirmedHint
  ?`<div class="eyebrow">Convite · ${safe(roleBadge)}</div><h2>E-mail confirmado!</h2><p class="muted"><strong>${safe(preview.full_name)}</strong> · ${safe(preview.school_name)}</p><div class="inline-note" role="status">Seu e-mail está confirmado. Digite sua senha para entrar e ativar o acesso à escola.</div>${loginMarkup}<div class="divider" style="margin:24px 0;border-bottom:1px solid #e2e8f0"></div><p class="small muted">Ainda não definiu sua senha?</p>${signupMarkup}`
  :`<div class="eyebrow">Convite · ${safe(roleBadge)}</div><h2>Administrar ${safe(preview.school_name)}</h2><p class="muted">Olá, <strong>${safe(preview.full_name)}</strong> (${safe(preview.email)})${preview.also_teacher?' · Inclui habilitação como professor':''}</p>${signupMarkup}<div class="divider" style="margin:24px 0;border-bottom:1px solid #e2e8f0"></div><p class="small muted">Já possui conta no Campanella ou já confirmou seu e-mail?</p>${loginMarkup}`);
}
async function resolveInviteAndEmailCallback(){
 const rawHash=location.hash||'';
 const searchParams=new URLSearchParams(location.search);
 let profToken=cleanTokenValue(searchParams.get('professor')||(rawHash.startsWith('#professor/')?rawHash.slice('#professor/'.length):''));
 let adminToken=cleanTokenValue(searchParams.get('admin_convite')||(rawHash.startsWith('#admin/')?rawHash.slice('#admin/'.length):''));
 const hashParts=rawHash.split('#').filter(Boolean);
 const authParamStr=hashParts.find(p=>p.includes('access_token=')||p.includes('error=')||p.includes('error_code=')||p.includes('type='))||'';
 const authParams=new URLSearchParams(authParamStr);
 const accessToken=authParams.get('access_token'),refreshToken=authParams.get('refresh_token');
 if(accessToken&&refreshToken&&hashParts.length>1){
  try{await sb.auth.setSession({access_token:accessToken,refresh_token:refreshToken});}catch(e){console.warn('setSession:',e.message);}
 }
 const type=authParams.get('type')||searchParams.get('type')||'';
 const errorCode=authParams.get('error_code')||searchParams.get('error_code')||'';
 const errorDesc=authParams.get('error_description')||searchParams.get('error_description')||'';
 const isEmailConfirm=!passwordRecoveryRoute()&&(type==='signup'||type==='email'||errorCode==='otp_expired'||/email.*(link|expired|invalid)/i.test(errorDesc));
 if((authParamStr.includes('error=')||authParamStr.includes('access_token='))&&(profToken||adminToken||isEmailConfirm)){
  const cleanUrl=location.pathname+(profToken?`#professor/${profToken}`:adminToken?`#admin/${adminToken}`:'');
  history.replaceState({},'',cleanUrl);
 }
 return {profToken,adminToken,isEmailConfirm};
}
function withTimeout(promise, ms, fallbackValue=undefined, opName='Operação'){
 let timer;
 const standardPromise=Promise.resolve(promise);
 const timeoutPromise=new Promise((resolve,reject)=>{
  timer=setTimeout(()=>{
   if(fallbackValue!==undefined){
    console.warn(`${opName} excedeu ${ms}ms. Prosseguindo com fallback.`);
    resolve(fallbackValue);
   }else{
    reject(new Error(`${opName} excedeu tempo limite de ${ms/1000}s`));
   }
  },ms);
 });
 return Promise.race([
  standardPromise.finally(()=>clearTimeout(timer)),
  timeoutPromise
 ]);
}
let initAttemptCount=0;
async function initialize(){
 if(location.hash.startsWith('#portal/'))return publicPortalStart(location.hash.slice(8));
 if(location.hash.startsWith('#orcamento/'))return publicOrcamentoStart(location.hash.slice(11));
 if(location.hash.startsWith('#pre-matricula/'))return publicStart(location.hash.slice(15));
 if(location.hash.startsWith('#assinar/'))return publicStart(location.hash.slice(9));
 if(location.hash.startsWith('#entrevista/'))return externalStart(location.hash.slice('#entrevista/'.length));
 try{
  const routeState=await withTimeout(resolveInviteAndEmailCallback(),8000,{},'resolveInvite');
  if(routeState.profToken||(routeState.isEmailConfirm&&(localStorage.getItem('campanella:v6:convite')||localStorage.getItem('campanella:v6:convite_signup_done')))){
   const {data:{session}}=await withTimeout(sb.auth.getSession(),6000,{data:{session:null}},'getSession');
   return calendar.inviteLanding(routeState.profToken||localStorage.getItem('campanella:v6:convite')||'',session,{emailConfirmed:routeState.isEmailConfirm});
  }
  if(routeState.adminToken||(routeState.isEmailConfirm&&(localStorage.getItem('campanella:v7:admin_convite')||localStorage.getItem('campanella:v7:admin_signup_done')))){
   const {data:{session}}=await withTimeout(sb.auth.getSession(),6000,{data:{session:null}},'getSession');
   return adminInviteLanding(routeState.adminToken||localStorage.getItem('campanella:v7:admin_convite')||'',session,{emailConfirmed:routeState.isEmailConfirm});
  }
  if(routeState.isEmailConfirm)ui.emailConfirmCallback=true;
  if(passwordRecoveryRoute()){
   const {data:{session}}=await withTimeout(sb.auth.getSession(),6000,{data:{session:null}},'getSession');ui.user=null;
   $('#app').innerHTML=session?newPasswordPage():forgotPasswordPage('O link de recuperação está inválido ou expirou. Solicite um novo e-mail.');return;
  }
  const {data:{session},error}=await withTimeout(sb.auth.getSession(),8000,{data:{session:null}},'getSession');if(error)throw error;
  if(!session){ui.user=null;ui.schoolId=null;$('#app').innerHTML=login();return;}
  ui.user=session.user;ui.emailConfirmCallback=false;
  await processPendingAdminInvite();
  await calendar.processPendingInvite();
  const {data:isMaster,error:masterError}=await withTimeout(sb.rpc('is_platform_admin'),8000,{data:false},'is_platform_admin');if(masterError)throw masterError;ui.isPlatformAdmin=!!isMaster;
  await withTimeout(loadSchools(),10000,undefined,'loadSchools');if(ui.isPlatformAdmin)await loadPlatformData();
  if(!ui.schoolId){if(await calendar.enterTeacherIfApplicable()){calendar.renderCalendar();return;}if(ui.isPlatformAdmin){ui.page='licenses';render();}else $('#app').innerHTML=noSchoolPage();return;}
  applyPanelRouteFromHash();
  await withTimeout(refresh(),16000,undefined,'refresh');
  const driveReturn=new URLSearchParams(location.search).get('drive');
  if(driveReturn){toast(driveReturn==='connected'?'Google Drive conectado à escola.':'Não foi possível concluir a conexão com o Google Drive.',driveReturn!=='connected');history.replaceState({},'',location.pathname);}
 }catch(err){
  console.warn('Erro na tentativa de inicialização:',err);
  if(initAttemptCount<2){
   initAttemptCount++;
   console.log(`Tentando auto-recuperação da inicialização (tentativa ${initAttemptCount})...`);
   await new Promise(r=>setTimeout(r,500));
   return initialize();
  }
  if(ui.user&&ui.schoolId){
   try{render();return;}catch(_){}
  }
  if(typeof window.renderBootFailure==='function')window.renderBootFailure(err.message||'Falha na comunicação com os serviços.');
  else throw err;
 }
}
window.campanellaRetryInit=()=>initialize();
window.campanellaEmergencyRender=()=>{if(ui.user&&ui.schoolId&&document.querySelector('#app .boot')){try{render();return true;}catch(_){}}return false;};
const ensureBootCleared=()=>{if(typeof document!=='undefined'&&document.querySelector('#app .boot')&&!document.querySelector('#app .shell')){setTimeout(()=>{if(document.querySelector('#app .boot')&&!document.querySelector('#app .shell'))render();},300);}};
async function refresh(){
 if(ui.role==='teacher'){await calendar.load();calendar.renderCalendar();return;}
 const version=++refreshVersion,schoolId=ui.schoolId;
 if(!schoolId){if(ui.isPlatformAdmin){ui.page='licenses';render();}else $('#app').innerHTML=noSchoolPage();return;}
 await reloadLicenseState();if(!ui.licenseActive){for(const k of Object.keys(db))db[k]=[];render();return;}
 const [{data:members,error:memberError}]=await Promise.all([
  sb.from('school_members').select('user_id,role,created_at').eq('school_id',schoolId),
  (async()=>{try{await sb.rpc('crm_sync_pipeline',{p_school:schoolId});}catch(e){console.warn('Sync pipeline:',e?.message);}})(),
  (async()=>{
   if(dueCancellationsCheckedSchools.has(schoolId))return;
   dueCancellationsCheckedSchools.add(schoolId);
   try{
    const {error:dueErr}=await sb.rpc('apply_due_enrollment_cancellations',{p_school:schoolId});
    if(dueErr)console.warn('apply_due_enrollment_cancellations:',dueErr.message);
   }catch(e){console.warn('apply_due_enrollment_cancellations:',e?.message);}
  })()
 ]);
 if(version!==refreshVersion||ui.schoolId!==schoolId){ensureBootCleared();return;}
 if(memberError)throw memberError;
 const schoolMembers=members||[];
 const myMember=schoolMembers.find(m=>m.user_id===ui.user?.id)||((currentSchool().admin_user_id===ui.user?.id)?{user_id:ui.user.id,role:'admin'}:null);
 if(!myMember){await loadSchools();if(!ui.schoolId){$('#app').innerHTML=noSchoolPage();return;}ui.page='dashboard';return refresh();}
 const newData={};
 await Promise.all(Object.keys(db).map(async k=>{
  const all=[];const pageSize=500;const maxPages=(['leads','students','contracts','enrollments','interviews'].includes(k)||k.startsWith('crm_'))?20:1;
  if(k==='profiles'&&!schoolMembers.length){newData[k]=[];return;}
  for(let page=0;page<maxPages;page++){
   let q=sb.from(k).select('*');
   q=k==='profiles'?q.in('id',schoolMembers.map(m=>m.user_id)):q.eq('school_id',schoolId);
   const {data,error}=await q.order('created_at',{ascending:false}).range(page*pageSize,(page+1)*pageSize-1);
   if(version!==refreshVersion||ui.schoolId!==schoolId){ensureBootCleared();return;}
   if(error){
    if(k==='enrollments'){newData[k]=[];return;}
    throw error;
   }
   all.push(...(data||[]));if(!data||data.length<pageSize)break;
  }
  newData[k]=all;
 }));
 if(version!==refreshVersion||ui.schoolId!==schoolId){ensureBootCleared();return;}
 ui.schoolMembers=schoolMembers;ui.role='admin';
 Object.assign(db,newData);
 ui.driveConnection=null;
 calendar.invalidateCaches?.();
 await Promise.all([
  (async()=>{try{const {data:admData,error:admErr}=await sb.rpc('school_admin_list',{p_school:schoolId});ui.schoolAdmins=(!admErr&&admData)?admData:null;}catch(e){ui.schoolAdmins=null;}})(),
  calendar.getTeacherAccess().then(acc=>{ui.teacherAccess=acc||[];}).catch(()=>{ui.teacherAccess=[];}),
  calendar.loadSafe()
 ]);
 if(ui.page==='student-profile'&&ui.studentId){
  if(!lookup('students',ui.studentId)){
   ui.page=ui.studentReturnPage||'directory';ui.studentId=null;
  }else{
   try{await calendar.openStudent(ui.studentId,false,{force:true});}catch(e){}
  }
 }
 render();
}
let _lastRenderKey='';
function render(){
 if(!ui.user)return;
 if(ui.role==='teacher'){calendar.renderCalendar();return;}
 if(!ui.schoolId&&!ui.isPlatformAdmin){$('#app').innerHTML=noSchoolPage();return;}
 if(!ui.schoolId&&ui.isPlatformAdmin&&!ui.page.startsWith('profile')&&ui.page!=='licenses')ui.page='licenses';
 const curKey=`${ui.page}|${ui.studentId||''}`;
 const sameView=curKey===_lastRenderKey;
 const prevWinX=sameView?window.scrollX:0;
 const prevWinY=sameView?window.scrollY:0;
 const prevMainEl=document.querySelector('.main');
 const prevMainTop=sameView&&prevMainEl?prevMainEl.scrollTop:0;
 const prevContentEl=document.querySelector('.content');
 const prevContentTop=sameView&&prevContentEl?prevContentEl.scrollTop:0;
 _lastRenderKey=curKey;
 syncPanelRoute();
 const globalView=ui.isPlatformAdmin&&(ui.page==='licenses'||!ui.schoolId);
 $('#app').innerHTML=globalView?platformOnlyShell():shell();
 const restoreScroll=()=>{
  if(!sameView)return;
  const c=document.querySelector('.content');
  if(c&&prevContentTop)c.scrollTop=prevContentTop;
  const m=document.querySelector('.main');
  if(m&&prevMainTop)m.scrollTop=prevMainTop;
  if(prevWinY||prevWinX)window.scrollTo(prevWinX,prevWinY);
 };
 if(ui.page==='licenses'&&ui.isPlatformAdmin){$('#pageContent').innerHTML=licensesView();restoreScroll();return;}
 if(ui.page==='profile'||ui.page.startsWith('profile-')){$('#pageContent').innerHTML=profileView();restoreScroll();return;}
 if(ui.page==='schools'){$('#pageContent').innerHTML=schoolsView();restoreScroll();return;}
 if(ui.page==='student-profile'){$('#pageContent').innerHTML=studentProfilePage();restoreScroll();return;}
 if(ui.page==='settings-backup'&&!EXTERNAL_SIGNATURE_ENABLED)ui.page='settings';
 if(ui.page==='settings-enrollment-rules')ui.page='settings';
 if(ui.page==='settings'||ui.page.startsWith('settings-')){$('#pageContent').innerHTML=settingsView();restoreScroll();return;}
 if(!ui.licenseActive&&!ui.licenseChecking){$('#pageContent').innerHTML=licenseBlockView();restoreScroll();return;}
 if(isCurrentSchoolCrmOnly()&&MANAGEMENT_PAGES.includes(ui.page)){
  $('#pageContent').innerHTML=planUpgradeBlockedView(ui.page);
  restoreScroll();
  return;
 }
 const func={dashboard,calendar:calendar.view,leads:crm.view,interviews:interviewsView,contracts:contractsView,students:studentsView,directory:directoryView,teachers:teachersView,packages:packagesView,templates:templatesView}[ui.page]||dashboard;
 $('#pageContent').innerHTML=func();
 restoreScroll();
}
function isPreexistingContract(c){return !!(c&&(c.template_version==='preexisting'||c.terms?.is_preexisting_contract||String(c.audit?.method||'').startsWith('preexisting_')));};
function enrollmentForContract(c){if(!c)return null;const list=db.enrollments||[];return (c.enrollment_id&&list.find(e=>e.id===c.enrollment_id))||null;}
function formatOverflowPolicyLabel(p){
 if(p==='to_reschedule')return 'Deixar em A reagendar (sem data)';
 if(p==='schedule_after_end')return 'Agendar após o término do contrato';
 if(p==='expire')return 'Expirar (opção antiga)';
 if(p==='makeup_after_end')return 'Reposição após término (opção antiga)';
 if(p==='carry_over')return 'Crédito para rematrícula (opção antiga)';
 return p||'Deixar em A reagendar (sem data)';
}
async function waitAndRefreshAfterActivation(studentId,contractId){
 await refresh();
 const targetStudent=studentId||lookup('contracts',contractId)?.student_id||null;
 const targetContract=contractId?lookup('contracts',contractId):null;
 const expectsLessons=Boolean(targetStudent&&targetContract&&targetContract.terms?.calendar_v6?.slot_ids?.length&&Number(targetContract.terms?.remaining_lessons??targetContract.terms?.lessons_count??0)>0);
 if(expectsLessons&&typeof calendar.waitForSeededLessons==='function'){
  const ready=await calendar.waitForSeededLessons(targetStudent,targetContract.id,{
   onWaiting:()=>{startBusy('Gerando aulas no calendário...');}
  }).finally(()=>{finishBusy();});
  if(ready)await refresh();
 }
}
function scheduledCancellationDate(c){
 const e=enrollmentForContract(c);
 const eff=e?.cancellation_effective_date||c?.audit?.scheduled_cancellation?.effective_date||'';
 const hasScheduled=e
  ?(Boolean(e.cancellation_notice_at&&eff)&&['active','scheduled','expired'].includes(e.status))
  :(c?.status==='signed'&&Boolean(c?.audit?.scheduled_cancellation?.effective_date));
 return hasScheduled&&eff>=today()?eff:'';
}
function enrollmentState(c){
 const e=enrollmentForContract(c);
 if(e){
  if(e.status==='cancelled')return 'cancelled';
  if(e.status==='closed')return 'closed';
  if(e.status==='pending')return null;
  if(e.cancellation_notice_at&&e.cancellation_effective_date&&e.cancellation_effective_date<today())return 'cancelled';
  const start=e.start_date||c.terms?.start_date||'';
  const end=e.end_date||c.terms?.end_date||'';
  if(start&&start>today())return 'scheduled';
  return end&&diffDays(end)<0?'expired':'active';
 }
 if(c.status==='closed'||c.status==='superseded')return 'closed';
 if(c.status!=='signed')return null;
 if(c.terms?.start_date>today())return 'scheduled';
 return diffDays(c.terms?.end_date||'')<0?'expired':'active';
}
function contractExtraBadges(c){
 let badges='';
 const schedCancel=scheduledCancellationDate(c);
 if(schedCancel){
  badges+=` <span class="pill pill-sent" title="Cancelamento agendado">Cancelamento agendado para ${dateBR(schedCancel)}</span>`;
 }
 if(Array.isArray(c.audit?.addendums)&&c.audit.addendums.length){
  badges+=` <span class="pill pill-signed" title="Contrato com aditivo registrado">Aditivo (${c.audit.addendums.length})</span>`;
 }
 return badges;
}
function enrollmentTag(c){const ext=contractExtraBadges(c);const st=enrollmentState(c);if(st==='cancelled')return '<span class="pill pill-void">Cancelada</span>'+ext;if(isPreexistingContract(c)&&st!=='closed')return '<span class="pill pill-signed">Contrato preexistente</span>'+ext;if(c.status==='signed'&&c.audit?.method==='manual_registry')return `<span class="pill pill-signed">${st==='expired'?'Expirada · Manual':st==='scheduled'?'Agendada · Manual':'Assinado · Manual'}</span>`+ext;return (st==='closed'?'<span class="pill">Encerrada</span>':st==='scheduled'?'<span class="pill pill-sent">Agendada</span>':st==='expired'?'<span class="pill pill-sent">Expirada</span>':st==='active'?'<span class="pill pill-signed">Ativa</span>':contractTag(c))+ext;}
function contractTag(c){const ext=contractExtraBadges(c);if(isPreexistingContract(c))return '<span class="pill pill-signed">Contrato preexistente</span>'+ext;if(c.status==='pre_enrolled')return '<span class="pill pill-sent">Pré-matrícula feita</span>';if(c.status==='ready_manual')return '<span class="pill pill-sent">Contrato gerado · Assinatura pendente</span>';if(c.status==='sent'&&!externalSignatureFor(c.id))return '<span class="pill pill-sent">Aguardando pré-matrícula</span>';if(c.status==='signed'&&c.audit?.method==='manual_registry')return '<span class="pill pill-signed">Assinado · Registro manual</span>'+ext;return (c.status==='draft'?'<span class="pill">A enviar</span>':c.status==='sent'?'<span class="pill pill-sent">Enviado</span>':c.status==='signed'?(enrollmentState(c)==='expired'?'<span class="pill pill-sent">Expirado</span>':'<span class="pill pill-signed">Ativo</span>'):c.status==='closed'||c.status==='superseded'?'<span class="pill">Encerrado</span>':c.status==='void'?'<span class="pill pill-void">Cancelado</span>':tag(c.status))+ext;}
function expiryBadge(c){const d=diffDays(c.terms?.end_date||'');return `<span class="pill ${d<=30?'pill-sent':'pill-signed'}">${d<0?'Expirou há '+(-d)+' dias':d===0?'Expira hoje':d+' dias'}</span>`;}
function dashboard(){
 const isCrm=isCurrentSchoolCrmOnly();
 const signed=db.contracts.filter(c=>c.status==='signed');
 const exp=signed.filter(c=>diffDays(c.terms.end_date)<=30);
 const awaiting=db.contracts.filter(c=>['sent','pre_enrolled','ready_manual'].includes(c.status));
 const pending=db.leads.filter(l=>l.crm_outcome==='open'&&l.status!=='convertido').length;
 const fichas=db.leads.filter(l=>l.status!=='convertido'&&!!l.ficha_iniciada_at&&l.ficha_status!=='archived'&&!db.contracts.some(c=>c.lead_id===l.id&&c.status!=='void')).length;
 const agendamentos=(db.crm_appointments||[]).filter(a=>!a.completed_at&&(!a.date||a.date>=today())).length;
 const convertidos=db.leads.filter(l=>l.status==='convertido').length;

 const metrics=isCrm?[
  ['leads','Leads em andamento',pending,'leads'],
  ['interviews','Fichas de nivelamento',fichas,'interviews'],
  ['calendar','Agendamentos do CRM',agendamentos,'leads'],
  ['check','Leads convertidos',convertidos,'leads']
 ]:[
  ['leads','Leads em andamento',pending,'leads'],
  ['interviews','Fichas sem contrato',fichas,'interviews'],
  ['contracts','Pré-matrículas e contratos',awaiting.length,'contracts'],
  ['students','Matrículas a vencer',exp.length,'students']
 ];

 const shortcuts=isCrm?[
  ['leads','CRM e interessados','Funil de atendimento e contatos'],
  ['interviews','Fichas de nivelamento','Entrevistas realizadas']
 ]:[
  ['leads','CRM e interessados','Acompanhe o funil de atendimento'],
  ['directory','Alunos','Histórico e cadastros de alunos'],
  ['contracts','Contratos','Assinaturas e documentos'],
  ['teachers','Professores','Equipe docente e acessos'],
  ['calendar','Calendário de aulas','Grade semanal dos professores'],
  ['packages','Pacotes de aulas','Planos e valores cadastrados']
 ];

 const mainPanel=isCrm?`
 <section class="panel plan-upgrade-panel">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:16px;padding:16px">
   <div>
    <span class="pill pill-crm">Plano Somente CRM</span>
    <h3 style="margin:6px 0 4px 0">Quer gerenciar matrículas, contratos e professores?</h3>
    <p class="muted small">Conheça nossos planos de gestão escolar (Essencial, Profissional e Avançado) a partir de R$ 129/mês.</p>
   </div>
   <button class="btn light" data-action="contactUpgradeSupport">${ico('school',16)} Ver planos e upgrades</button>
  </div>
 </section>`:card('Matrículas recentes',`<div class="recent-enrollments-table">${table(['Aluno','Pacote','Término','Estado'],signed.sort((a,b)=>a.terms.end_date.localeCompare(b.terms.end_date)).slice(0,8).map(c=>row([`<b>${safe(lookup('students',c.student_id)?.full_name||'—')}</b>`,safe(c.terms.package_name),dateBR(c.terms.end_date),enrollmentTag(c)])))}</div>`,`<button type="button" class="btn mini light" data-action="navigate" data-page="students">Ver todas</button>`);

 return `${heading('Início','Visão geral',`Resumo operacional de ${safe(currentSchool().name||'sua escola')}.`)}<div class="metric-grid">${metrics.map(([type,label,value,target])=>`<button type="button" class="metric metric-action" data-action="navigate" data-page="${target}"><div class="metric-top"><span class="metric-icon">${ico(type,16)}</span><span class="metric-label">${label}</span><span class="metric-open">Abrir</span></div><div class="metric-bottom"><div class="metric-body"><span class="metric-value">${value}</span></div><span class="metric-go">${ico('arrow',12)}</span></div></button>`).join('')}</div><div class="dashboard-split">${mainPanel}<section class="panel home-actions"><div class="panel-head"><div class="home-actions-title"><h2>Acesso rápido</h2></div></div><div class="home-shortcuts">${shortcuts.map(([type,title,subtitle])=>`<button class="home-shortcut" data-action="navigate" data-page="${type}"><span class="shortcut-ico">${ico(type,18)}</span><span class="shortcut-copy"><b>${title}</b><small>${subtitle}</small></span>${ico('arrow',14)}</button>`).join('')}</div></section></div>`;
}
function leadsView(){
 const list=db.leads.filter(l=>l.status!=='convertido'&&(!ui.search||[l.name,l.student2_name,l.phone,l.guardian_name].filter(Boolean).join(' ').toLowerCase().includes(ui.search))&&(ui.leadStatus==='all'||ui.leadStatus==='com_ficha'&&!!l.ficha_iniciada_at||ui.leadStatus==='sem_ficha'&&!l.ficha_iniciada_at||ui.leadStatus===l.status));
 const markup=list.map(l=>{
  const initialized=!!l.ficha_iniciada_at||db.interviews.some(i=>i.lead_id===l.id);
  const isDuo=l.kind==='dupla'||!!l.student2_name;
  const leadTitle=isDuo?`<b>${safe(l.name)} & ${safe(l.student2_name||'2º Aluno')}</b> <span class="pill pill-signed" style="margin-left:4px">Dupla</span>`:`<b>${safe(l.name)}</b>`;
  return row([`${leadTitle}<div class="muted">${safe(l.guardian_name||'')}</div>`,safe(l.phone),initialized?'<span class="pill pill-signed">Ficha iniciada</span>':tag(l.status),`<div class="actions actions-right">${!initialized?`<button class="table-action-btn primary" data-action="startFiche" data-id="${l.id}">${ico('plus',13)} <span>Criar ficha</span></button>`:`<button class="table-action-btn" data-action="navigateFiche" data-id="${l.id}">${ico('arrow',13)} <span>Ver ficha</span></button>`}<details class="contract-actions-dropdown"><summary class="table-action-btn" aria-label="Ações do lead"><span>Ações</span> ${ico('chevron',11)}</summary><div class="contract-actions-popover" role="menu"><button class="contract-menu-item" type="button" role="menuitem" data-action="editLead" data-id="${l.id}">${ico('edit',14)} Editar lead</button><button class="contract-menu-item danger" type="button" role="menuitem" data-action="removeLead" data-id="${l.id}">${ico('trash',14)} Excluir lead</button></div></details></div>`]);
 });
 return `${heading('Relacionamento','Leads','O lead entra em Fichas iniciais somente quando você escolher Criar ficha.','<button class="btn" data-action="editLead">＋ Novo lead</button>')}
 <section class="panel"><div class="panel-head panel-controls"><h2>Leads cadastrados</h2><div class="toolbar"><input class="search" id="search" placeholder="Buscar nome ou telefone…" value="${safe(ui.search)}"><label class="small">Etapa <select id="leadFilter">${[['all','Todos'],['sem_ficha','Sem ficha'],['com_ficha','Ficha iniciada'],['novo','Novo'],['entrevistado','Entrevistado'],['perdido','Desistiu']].map(([k,v])=>`<option value="${k}" ${ui.leadStatus===k?'selected':''}>${v}</option>`).join('')}</select></label></div></div>${table(['Nome','Telefone','Etapa','Ações'],markup,'Nenhum lead neste filtro.')}</section>`;
}

function leadForm(id){
 const l=lookup('leads',id)||{};
 const isDuo=l.kind==='dupla'||!!l.student2_name;
 showModal(`<h2>${id?'Editar lead':'Novo lead'}</h2><p class="modal-intro">Dados mínimos para começar o atendimento.</p><form id="leadForm" data-id="${id||''}"><div class="form-grid">
 <label class="field wide"><span>Modalidade</span><select name="kind" id="leadKindSelect"><option value="individual" ${!isDuo?'selected':''}>Individual (1 interessado)</option><option value="dupla" ${isDuo?'selected':''}>Dupla (2 interessados no mesmo horário)</option></select></label>
 <label class="field" id="leadName1Field"><span>${isDuo?'Nome do 1º interessado *':'Nome completo *'}</span><input name="name" type="text" value="${safe(l.name||'')}" required></label>
 <label class="field" id="leadStudent2Field" style="${isDuo?'':'display:none'}"><span>Nome do 2º interessado (dupla) *</span><input name="student2_name" type="text" value="${safe(l.student2_name||'')}"></label>
 ${input('Nome do responsável (se houver menor)','guardian_name',l.guardian_name,'text',false)}
 <div class="wide">${input('Telefone / WhatsApp','phone',l.phone,'tel')}</div></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Salvar lead</button></div></form>`);

 const updateLeadDuo=(duo)=>{
  const f2=document.getElementById('leadStudent2Field');
  if(f2){
   f2.style.display=duo?'':'none';
   const inp=f2.querySelector('input');
   if(inp)inp.required=duo;
  }
  const f1=document.querySelector('#leadName1Field span');
  if(f1)f1.textContent=duo?'Nome do 1º interessado *':'Nome completo *';
 };

 document.getElementById('leadKindSelect')?.addEventListener('change',e=>{
  updateLeadDuo(e.target.value==='dupla');
 });
}
function formatPackageDuration(p){
 const labels={mensal:'Mensal (1 mês)',trimestral:'Trimestral (3 meses)',semestral:'Semestral (6 meses)',anual:'Anual (12 meses)',personalizado:p?.duration_months?`${p.duration_months} mês(es)`:'Personalizado'};
 if(p?.duration_type&&labels[p.duration_type])return labels[p.duration_type];
 if(p?.duration_months)return `${p.duration_months} mês(es)`;
 return 'Não informada — edite o pacote';
}
function packagesView(){return `${heading('Serviços e contratos','Pacotes de aulas','Pacotes reutilizáveis ou matrículas personalizadas sem pacote.','<button class="btn" data-action="editPackage">＋ Novo pacote</button>')}${card('Pacotes cadastrados',table(['Pacote','Duração','Aulas','Frequência','Modelo vinculado','Valor','Ações'],db.packages.map(p=>row([`<b>${safe(p.name)}</b>`,safe(formatPackageDuration(p)),`${p.lessons_count} aulas`,`${p.weekly_frequency}x/semana`,safe(lookup('contract_types',p.contract_type_id)?.name||'Escolher ao matricular'),money(p.default_total),`<div class="actions actions-right"><button class="table-action-btn edit" data-action="editPackage" data-id="${p.id}">${ico('edit',13)} <span>Editar</span></button><button class="table-action-btn danger" data-action="removePackage" data-id="${p.id}">${ico('trash',13)} <span>Excluir</span></button></div>`])),'Nenhum pacote cadastrado.'),`<span class="muted small">${db.packages.length} pacote(s)</span>`)}<div class="notice">Para um plano especial, selecione <b>Personalizado · sem pacote</b> ao preencher a ficha inicial. Você poderá definir quantidades, valores e horários manualmente.</div>`;}
function packageForm(id){const p=lookup('packages',id)||{};const durType=p.duration_type||(p.duration_months===6?'semestral':p.duration_months===12?'anual':p.duration_months===3?'trimestral':p.duration_months===1?'mensal':'');showModal(`<h2>${id?'Editar pacote':'Novo pacote'}</h2><form id="packageForm" data-id="${id||''}"><div class="form-grid"><div class="wide">${input('Nome do pacote','name',p.name||'')}</div><label class="field"><span>Modalidade</span><select name="kind" id="packageKindSelect"><option value="individual" ${p.kind==='individual'?'selected':''}>Individual</option><option value="dupla" ${p.kind==='dupla'?'selected':''}>Dupla</option></select></label><label class="field"><span>Duração do pacote (opcional)</span><select name="duration_type" id="packageDurationType"><option value="" ${!durType?'selected':''}>Não especificada (pelas aulas)</option><option value="semestral" ${durType==='semestral'?'selected':''}>Semestral (6 meses)</option><option value="anual" ${durType==='anual'?'selected':''}>Anual (12 meses)</option><option value="trimestral" ${durType==='trimestral'?'selected':''}>Trimestral (3 meses)</option><option value="mensal" ${durType==='mensal'?'selected':''}>Mensal (1 mês)</option><option value="personalizado" ${durType==='personalizado'?'selected':''}>Personalizado (em meses)</option></select></label>${input('Duração em meses (opcional)','duration_months',p.duration_months||'','number',false)}${input('Quantidade de aulas','lessons_count',p.lessons_count||24,'number')}${input('Aulas por semana','weekly_frequency',p.weekly_frequency||1,'number')}${input('Valor padrão (R$)','default_total',p.default_total??1200,'number')}<label class="field wide"><span>Modelo de contrato associado (opcional)</span><select name="contract_type_id"><option value="">Nenhum · escolha na matrícula</option>${options(db.contract_types.filter(t=>t.active),p.contract_type_id)}</select></label><label class="field"><span>Situação</span><select name="active"><option value="true" ${p.active!==false?'selected':''}>Ativo</option><option value="false" ${p.active===false?'selected':''}>Inativo</option></select></label></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Salvar pacote</button></div></form>`);
 document.getElementById('packageDurationType')?.addEventListener('change',e=>{
  const mInput=document.querySelector('#packageForm input[name="duration_months"]');
  if(!mInput)return;
  const map={mensal:1,trimestral:3,semestral:6,anual:12};
  if(map[e.target.value])mInput.value=String(map[e.target.value]);
 });
}
function ficheStage(l,i){return i?.pipeline_status||l.ficha_status||'open';}
function interviewsView(){
 const list=db.leads.filter(l=>l.status!=='convertido'&&(l.ficha_iniciada_at||db.interviews.some(i=>i.lead_id===l.id)))
 .map(l=>({l,i:db.interviews.find(i=>i.lead_id===l.id)}))
 .filter(({l,i})=>{
  const stage=ficheStage(l,i);
  if(ui.interviewTab==='lost'&&stage!=='lost')return false;
  if(ui.interviewTab==='archived'&&stage!=='archived')return false;
  if(ui.interviewTab==='current'&&(stage==='lost'||stage==='archived'))return false;
  if(ui.interviewStatus==='unfilled'&&i)return false;
  if(ui.interviewStatus==='ready'&&!i)return false;
  return !ui.search||[l.name,l.student2_name,i?.student2_name,l.phone,i?.course,lookup('teachers',i?.teacher_id)?.name].filter(Boolean).join(' ').toLowerCase().includes(ui.search);
 });
 return `${heading('Entrevistas','Fichas iniciais','Acompanhe entrevistas pedagógicas, pacotes propostos e encaminhamento para matrícula.')}
 <section class="panel"><div class="panel-head panel-controls"><div class="tabs" role="group" aria-label="Etapas da ficha">${[['current','Em andamento'],['lost','Desistiu'],['archived','Arquivadas']].map(([k,v])=>`<button class="btn ${ui.interviewTab===k?'':'light'}" data-action="interviewTab" data-tab="${k}">${v} <span class="tab-count">${db.leads.filter(l=>l.status!=='convertido'&&(l.ficha_iniciada_at||db.interviews.some(i=>i.lead_id===l.id))&& (k==='current'?!['lost','archived'].includes(ficheStage(l,db.interviews.find(i=>i.lead_id===l.id))):ficheStage(l,db.interviews.find(i=>i.lead_id===l.id))===k)).length}</span></button>`).join('')}</div><div class="toolbar"><input id="search" class="search" placeholder="Buscar lead, curso ou professor" value="${safe(ui.search)}"><label class="small">Preenchimento <select id="interviewFilter">${[['all','Todos'],['unfilled','A preencher'],['ready','Preenchida']].map(([v,t])=>`<option value="${v}" ${ui.interviewStatus===v?'selected':''}>${t}</option>`).join('')}</select></label></div></div>${table(['Lead','Professor responsável','Curso / pacote','Preenchimento','Contrato','Ações'],list.map(({l,i})=>{
  const ct=db.contracts.filter(c=>c.interview_id===i?.id&&c.status!=='void').sort((a,b)=>b.created_at.localeCompare(a.created_at))[0];
  const invite=db.interview_invites?.find(x=>x.lead_id===l.id&&!x.revoked_at&&!x.used_at&&new Date(x.expires_at)>new Date());
  const st=ficheStage(l,i);
  const isDuo=(i?.kind==='dupla'||(!i?.kind&&(l.kind==='dupla'||!!l.student2_name)));
  const s2Name=i?.student2_name||l.student2_name;
  const nameLabel=isDuo&&s2Name?`<b>${safe(l.name)} & ${safe(s2Name)}</b> <span class="pill pill-signed" style="margin-left:4px">Dupla</span>`:`<b>${safe(l.name)}</b>`;
  return row([`${nameLabel}<div class="muted">${safe(l.phone)}</div>`,safe(lookup('teachers',i?.teacher_id)?.name||lookup('teachers',invite?.teacher_id)?.name||'—')+(i?.interviewer_teacher_id&&i.interviewer_teacher_id!==i.teacher_id?`<div class="small muted">Entrevistador: ${safe(interviewerName(i.interviewer_teacher_id))}</div>`:''),i?`${safe(i.course||'Inglês')}<div class="small muted">${safe(lookup('packages',i.package_id)?.name||'')}</div>`:'<span class="muted">—</span>',i?'<span class="pill pill-signed">Preenchida</span>':'<span class="pill pill-sent">A preencher</span>',ct?contractTag(ct):'<span class="pill">Não gerado</span>',`<div class="actions actions-right"><details class="contract-actions-dropdown interview-actions-menu"><summary class="table-action-btn"><span>Ações</span> ${ico('chevron',11)}</summary><div class="contract-actions-popover" role="menu">${st==='open'&&i&&!ct?`<button class="contract-menu-item" type="button" role="menuitem" data-action="newContract" data-id="${safe(l.id)}">Matricular</button>`:''}${st==='open'&&(!i||!ct)?`<button class="contract-menu-item" type="button" role="menuitem" data-action="inviteInterview" data-id="${safe(l.id)}">Link do entrevistador</button>`:''}<button class="contract-menu-item" type="button" role="menuitem" data-action="editInterview" data-id="${safe(l.id)}">${i?'Editar ficha':'Preencher ficha'}</button>${ct?`<button class="contract-menu-item" type="button" role="menuitem" data-action="openInterviewContract" data-id="${safe(ct.id)}">Abrir contrato</button>`:''}${st==='lost'||st==='archived'?`<button class="contract-menu-item" type="button" role="menuitem" data-action="interviewStage" data-id="${safe(l.id)}" data-stage="open">Retomar ficha</button>`:`<button class="contract-menu-item danger" type="button" role="menuitem" data-action="interviewStage" data-id="${safe(l.id)}" data-stage="lost">Registrar desistência</button><button class="contract-menu-item" type="button" role="menuitem" data-action="interviewStage" data-id="${safe(l.id)}" data-stage="archived">Arquivar ficha</button>`}</div></details></div>`]);
 }),'Nenhuma ficha nesta aba.')}</section>`;
}

function ficheCreatedPopup(leadId){
 const l=lookup('leads',leadId);if(!l)return;
 const isDuo=l.kind==='dupla'||!!l.student2_name;
 const displayName=isDuo&&l.student2_name?`${safe(l.name)} & ${safe(l.student2_name)}`:safe(l.name);
 const teachers=db.teachers.filter(t=>t.active!==false);const scheduledTeacher=(db.crm_appointments||[]).find(a=>a.lead_id===leadId&&a.state==='scheduled')?.teacher_id||'';
 showModal(`<div class="fiche-popup"><div class="fiche-popup-symbol" aria-hidden="true">✓</div><div class="eyebrow">Etapa criada</div><h2>Orçamento preparado</h2><p class="modal-intro"><strong>${displayName}</strong> está com o orçamento em aberto. Você pode preenchê-lo diretamente ou gerar o link para o professor/entrevistador.</p><div class="fiche-choice-grid"><div class="fiche-choice"><span class="fiche-choice-icon">▤</span><h3>Preencher agora</h3><p>Abra o formulário de orçamento e informe o curso, horários e condições financeiras.</p><button type="button" class="btn" data-action="editInterview" data-id="${leadId}">Abrir orçamento →</button></div><form id="quickInterviewInviteForm" class="fiche-choice" data-lead="${leadId}"><span class="fiche-choice-icon">↗</span><h3>Enviar ao entrevistador</h3><p>Escolha quem vai preencher. O link é individual e pode ser usado direto pelo professor/administrador.</p><label class="field"><span>Entrevistador</span><select name="teacher_id" required><option value="">Selecione o entrevistador</option>${interviewerOptions(scheduledTeacher)}</select></label><button class="btn light" type="submit">Gerar link →</button></form></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Concluir depois</button></div></div>`);
}
function normalSchedule(schedule,weeklyDays=[],lessonTime='18:00'){
 const src=Array.isArray(schedule)&&schedule.length?schedule:(weeklyDays||[]).map(day=>({day:Number(day),time:String(lessonTime||'18:00').slice(0,5)}));
 return src.filter(x=>Number.isInteger(Number(x.day))&&Number(x.day)>=0&&Number(x.day)<=6).map(x=>({day:Number(x.day),time:String(x.time||lessonTime||'18:00').slice(0,5)})).sort((a,b)=>a.day-b.day);
}
function scheduleHTML(schedule,weeklyDays=[],lessonTime='18:00'){
 const times=new Map(normalSchedule(schedule,weeklyDays,lessonTime).map(x=>[x.day,x.time]));
 return `<fieldset class="schedule-editor"><legend>Dia e horário de cada aula</legend><p class="small muted">Cada dia pode ter um horário diferente. Marque o dia e informe a hora correspondente.</p><div class="schedule-rows">${days.map((label,i)=>`<div class="schedule-row"><label class="day-toggle"><input name="days" type="checkbox" value="${i}" ${times.has(i)?'checked':''}>${label}</label><label class="schedule-time">Horário <input name="lesson_time_${i}" type="time" value="${safe(times.get(i)||lessonTime||'18:00').slice(0,5)}" ${times.has(i)?'':'disabled'}></label></div>`).join('')}</div></fieldset>`;
}
function readSchedule(form,expected=null,allowEmpty=false){
 const result=$$('input[name="days"]:checked',form).map(node=>{const day=Number(node.value),time=form.elements[`lesson_time_${day}`]?.value;if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time||''))throw new Error(`Informe o horário válido de ${days[day]}.`);return {day,time};}).sort((a,b)=>a.day-b.day);
 if(!result.length&&!allowEmpty)throw new Error('Escolha pelo menos um dia de aula.');
 if(expected!==null&&Number(expected)!==result.length)throw new Error(`Selecione exatamente ${expected} dia(s) de aula.`);
 return result;
}
function formatSchedule(schedule,weeklyDays=[],lessonTime='18:00'){
 const rows=normalSchedule(schedule,weeklyDays,lessonTime);
 return rows.length?rows.map(x=>`${days[x.day]} · ${x.time}`).join('  |  '):'Não informado';
}
function dbCalendarSlotId(item,selected){return calendar.slotIdForSchedule(item,selected);}
function scheduleFromRecord(i){return normalSchedule(i?.lesson_schedule||i?.current_schedule,i?.weekly_days||i?.current_weekly_days,i?.lesson_time||i?.current_lesson_time||'18:00')}
function weeksOrCustom(){return `<option value="">Personalizado · sem pacote</option>`;}
function hasValidContractModels(kind){
 const allowed=kind==='dupla'?['dupla','menor']:['individual','menor'];
 return db.contract_types.some(t=>t.active&&allowed.includes(t.kind)&&analyzeContractMarkers(t.body_text||'',t.kind).valid);
}
function contractOptions(kind,pkgId,selected=''){
 const pkg=lookup('packages',pkgId),allowed=kind==='dupla'?['dupla','menor']:['individual','menor'];
 const validTypes=db.contract_types.filter(t=>t.active&&allowed.includes(t.kind)&&analyzeContractMarkers(t.body_text||'',t.kind).valid);
 const associated=validTypes.find(t=>t.id===pkg?.contract_type_id);
 const isSelectedValid=selected==='preexisting'||validTypes.some(t=>`custom:${t.id}`===selected);
 const fallbackType=associated||validTypes.find(t=>t.kind===kind)||validTypes[0]||null;
 const defaultValue=isSelectedValid?selected:(fallbackType?`custom:${fallbackType.id}`:'');
 const preexistingOpt=`<option value="preexisting" ${defaultValue==='preexisting'?'selected':''}>★ Contrato preexistente (Sem contrato digital)</option>`;
 return `<option value="">Selecione um modelo DOCX validado</option>`+preexistingOpt+validTypes.map(t=>`<option value="custom:${t.id}" ${defaultValue===`custom:${t.id}`?'selected':''}>${safe(t.name)}${t.id===associated?.id?' · Associado ao pacote':''}</option>`).join('');
}
function onPackageSelection(form,p){
 if(!form)return;
 const custom=!p;
 const isOngoing=form.querySelector('input[name="enrollment_origin"]:checked')?.value==='ongoing'||form.elements.enrollment_origin?.value==='ongoing';
 if(form.elements.lessons_count){form.elements.lessons_count.readOnly=!custom;form.elements.lessons_count.required=true;}
 if(form.elements.weekly_frequency){form.elements.weekly_frequency.readOnly=!custom;form.elements.weekly_frequency.required=true;}
 if(form.elements.end_date&&!isOngoing)form.elements.end_date.dataset.calManualEdited='0';
 if(p){
  if(form.elements.lessons_count)form.elements.lessons_count.value=p.lessons_count;
  if(form.elements.weekly_frequency)form.elements.weekly_frequency.value=p.weekly_frequency;
  if(form.elements.total_amount&&(!form.elements.total_amount.value||!Number(form.elements.total_amount.value))){
   form.elements.total_amount.value=Number(p.default_total).toFixed(2);
  }
  if(form.elements.installments&&form.elements.installments.dataset.userEdited!=='1'){
   const pkgMonths=Number(p.duration_months)||{mensal:1,trimestral:3,semestral:6,anual:12}[p.duration_type]||null;
   if(pkgMonths&&pkgMonths>0){
    form.elements.installments.value=String(pkgMonths);
   }
  }
  updateInstallment(form);
 }
 const type=form.elements.type_option;
 if(type){const kind=form.dataset.kind||'individual';type.innerHTML=contractOptions(kind,p?.id,p?.contract_type_id?'':type.value);renderContractExtra();}
 syncContractExtraFields(form);
 updateWeeklyPickerIndicators(form);
}
function financialSectionHTML({total='', installments='6', installmentAmount='', firstInstallmentAmount='', firstDueDate='', secondDueDate='', hasCustomFirst=false, showExtenso=false, totalExtenso='', enrollmentMode='package', discountAmount='', discountUntil='', discountReason=''}){
 const firstDue=firstDueDate||today();
 const secondDue=hasCustomFirst?(secondDueDate||(firstDue?plusMonth(firstDue):'')):'';
 const firstAmt=hasCustomFirst?(firstInstallmentAmount||installmentAmount||''):'';
 const hasDiscount=Boolean(discountAmount||discountUntil||discountReason);
 const instLabel=hasCustomFirst?'Valor das demais parcelas (R$)':(enrollmentMode==='recurrence'?'Valor mensal / da parcela (R$)':'Valor da parcela');
 return `
  ${input('Valor total (R$)','total_amount',total,'number')}
  ${showExtenso?input('Valor por extenso','total_extenso',totalExtenso||amountWords(total||0),'text'):''}
  ${input('Número de parcelas','installments',installments,'number')}
  <label class="field wide checkrow" style="margin:4px 0 8px 0">
    <input type="checkbox" name="has_custom_first_installment" class="toggle-first-inst" ${hasCustomFirst?'checked':''}>
    <span>Primeira parcela com valor ou data diferente (entrada / matrícula)</span>
  </label>
  <div class="custom-first-block wide form-grid" style="${hasCustomFirst?'':'display:none;'}background:var(--bg-muted,rgba(255,255,255,0.03));border:1px dashed var(--border-color,rgba(255,255,255,0.15));border-radius:8px;padding:12px;margin-bottom:12px">
    ${input('Valor da 1ª parcela (R$)','first_installment_amount',firstAmt,'number',false)}
    ${input('Vencimento das demais parcelas','second_due_date',secondDue,'date',false)}
  </div>
  <label class="field"><span class="installment-amount-label">${instLabel}</span><input name="installment_amount" type="number" step="0.01" value="${safe(installmentAmount)}" required></label>
  <label class="field"><span class="first-due-label">${hasCustomFirst?'Vencimento da 1ª parcela':'Primeiro vencimento'}</span><input name="first_due_date" type="date" value="${safe(firstDue)}" required></label>
  <label class="field wide checkrow" style="margin:4px 0 8px 0">
    <input type="checkbox" name="has_special_discount" class="toggle-special-discount" ${hasDiscount?'checked':''}>
    <span>Conceder desconto ou condição especial na matrícula</span>
  </label>
  <div class="special-discount-block wide form-grid" style="${hasDiscount?'':'display:none;'}background:var(--bg-muted,rgba(255,255,255,0.03));border:1px dashed var(--border-color,rgba(255,255,255,0.15));border-radius:8px;padding:12px;margin-bottom:12px">
    ${input('Valor ou percentual do desconto (R$ / %)','discount_amount',discountAmount,'text',false)}
    ${input('Desconto válido até (opcional)','discount_until',discountUntil,'date',false)}
    <div class="wide">${input('Motivo / condição do desconto','discount_reason',discountReason,'text',false)}</div>
  </div>
 `;
}
function toggleSpecialDiscount(f){
 if(!f)return;
 const checked=!!f.elements.has_special_discount?.checked;
 const block=f.querySelector('.special-discount-block');
 if(block)block.style.display=checked?'grid':'none';
 if(!checked){
  if(f.elements.discount_amount)f.elements.discount_amount.value='';
  if(f.elements.discount_until)f.elements.discount_until.value='';
  if(f.elements.discount_reason)f.elements.discount_reason.value='';
 }
}
function toggleCustomFirstInstallment(f){
 if(!f)return;
 const checked=!!f.elements.has_custom_first_installment?.checked;
 const block=f.querySelector('.custom-first-block');
 const amountLabel=f.querySelector('.installment-amount-label');
 const dueLabel=f.querySelector('.first-due-label');
 const isRecurrence=f.elements.enrollment_mode?.value==='recurrence';
 if(block)block.style.display=checked?'grid':'none';
 if(amountLabel)amountLabel.textContent=checked?'Valor das demais parcelas (R$)':(isRecurrence?'Valor mensal / da parcela (R$)':'Valor da parcela');
 if(dueLabel)dueLabel.textContent=checked?'Vencimento da 1ª parcela':'Primeiro vencimento';
 if(checked){
  if(f.elements.first_installment_amount&&!f.elements.first_installment_amount.value){
   f.elements.first_installment_amount.value=f.elements.installment_amount?.value||'';
  }
  if(f.elements.second_due_date&&!f.elements.second_due_date.value&&f.elements.first_due_date?.value){
   f.elements.second_due_date.value=plusMonth(f.elements.first_due_date.value);
  }
 }else{
  if(f.elements.first_installment_amount)f.elements.first_installment_amount.value='';
  if(f.elements.second_due_date)f.elements.second_due_date.value='';
 }
 updateInstallment(f);
 syncContractExtraFields(f);
}
function applyEnrollmentModeUI(f,mode){
 if(!f)return;
 const isManual=f.id==='manualEnrollmentForm';
 const isRenew=f.id==='renewForm';
 const pkgField=f.querySelector(isManual?'#manualPackageField':isRenew?'#renewPackageField':(f.id==='interviewForm'?'#interviewPackageField':'#externalPackageField'));
 const lessonsCount=f.elements.lessons_count;
 const weeklyFreq=f.elements.weekly_frequency;
 const endDate=f.elements.end_date;
 const calBtn=f.querySelector('[data-action="calPreview"], #externalPreviewBtn');
 const calResult=f.querySelector('[data-cal-result], #externalForecast');
 const amountLabel=f.querySelector('.installment-amount-label');
 const hasCustomFirst=!!f.elements.has_custom_first_installment?.checked;
 const isOngoing=f.querySelector('input[name="enrollment_origin"]:checked')?.value==='ongoing'||f.elements.enrollment_origin?.value==='ongoing';
 if(amountLabel)amountLabel.textContent=hasCustomFirst?'Valor das demais parcelas (R$)':(mode==='recurrence'?'Valor mensal / da parcela (R$)':'Valor da parcela');
 if(mode==='recurrence'){
  if(pkgField)pkgField.style.display='none';
  if(f.elements.package_id){f.elements.package_id.value='';f.elements.package_id.required=false;}
  if(lessonsCount){lessonsCount.readOnly=!isOngoing;lessonsCount.placeholder=isOngoing?'Ex: 40 aulas':'Calculado automaticamente pelas datas';lessonsCount.required=true;}
  if(weeklyFreq){
   weeklyFreq.readOnly=!isOngoing;
   const slotName=f.id==='externalInterviewForm'?'interview_slot':'cal_slot';
   const checked=f.querySelectorAll(`input[name="${slotName}"]:checked`).length;
   weeklyFreq.value=checked||'1';
  }
  if(endDate){
   endDate.readOnly=false;endDate.required=true;endDate.placeholder=isOngoing?'Data final contratual':'';
   const startVal=f.elements.start_date?.value||f.elements.cal_start_date?.value||today();
   const instCount=Math.max(1,Number(f.elements.installments?.value)||6);
   if(!isOngoing&&!endDate.value&&startVal&&/^\d{4}-\d{2}-\d{2}$/.test(startVal)){
    endDate.value=plusMonth(startVal,instCount);
   }
  }
  if(calBtn)calBtn.textContent='Calcular total de aulas';
  if(calResult){
   const slotName=f.id==='externalInterviewForm'?'interview_slot':'cal_slot';
   const hasSlots=f.querySelectorAll(`input[name="${slotName}"]:checked`).length>0;
   const hasEnd=Boolean(endDate?.value&&/^2\d{3}-\d{2}-\d{2}$/.test(endDate.value));
   if(!hasEnd)calResult.textContent='Informe a data de término e marque os horários para calcular.';
   else if(!hasSlots)calResult.textContent='Marque os horários semanais do professor para calcular o total de aulas.';
  }
 }else if(mode==='custom'){
  if(pkgField)pkgField.style.display='none';
  if(f.elements.package_id){f.elements.package_id.value='';f.elements.package_id.required=false;}
  if(lessonsCount){lessonsCount.readOnly=false;lessonsCount.placeholder='Ex: 14 aulas';lessonsCount.required=true;}
  if(weeklyFreq){weeklyFreq.readOnly=false;if(!weeklyFreq.value)weeklyFreq.value='1';}
  if(endDate){endDate.readOnly=!isOngoing;endDate.required=isOngoing;endDate.placeholder=isOngoing?'Data final contratual':'Calculado pelas aulas';if(!isOngoing)endDate.dataset.calManualEdited='0';}
  if(calBtn)calBtn.textContent='Calcular última aula';
  if(calResult)calResult.textContent='';
 }else{
  if(pkgField)pkgField.style.display='';
  if(f.elements.package_id){f.elements.package_id.required=true;}
  if(lessonsCount){lessonsCount.readOnly=!isOngoing;lessonsCount.placeholder=isOngoing?'Ex: 40 aulas':'Selecione um pacote acima';lessonsCount.required=true;}
  if(weeklyFreq){weeklyFreq.readOnly=!isOngoing;}
  if(endDate){endDate.readOnly=!isOngoing;endDate.required=isOngoing;endDate.placeholder=isOngoing?'Data final contratual':'Calculado pelas aulas';if(!isOngoing)endDate.dataset.calManualEdited='0';}
  if(calBtn)calBtn.textContent='Calcular última aula';
  if(calResult)calResult.textContent='';
  const pkgSelect=f.querySelector('#manualPackage, #renewPackage, #interviewPackage, #externalPackage');
  if(pkgSelect?.value&&!lessonsCount?.value&&!f.elements.total_amount?.value){
   const curPkg=f.id==='externalInterviewForm'?(externalData?.packages||[]).find(x=>x.id===pkgSelect.value):lookup('packages',pkgSelect.value);
   if(curPkg)onPackageSelection(f,curPkg);
  }
 }
 if(isOngoing){
  if(f.elements.start_date){f.elements.start_date.readOnly=false;f.elements.start_date.required=true;}
  if(endDate){endDate.readOnly=false;endDate.required=true;endDate.placeholder='Data final contratual';}
 }
 if(endDate&&!endDate._recurrenceManualBound){
  endDate._recurrenceManualBound=true;
  endDate.addEventListener('input',()=>{endDate.dataset.recurrenceManual='1';});
  endDate.addEventListener('change',()=>{endDate.dataset.recurrenceManual='1';});
 }
 syncContractExtraFields(f);
 updateWeeklyPickerIndicators(f);
}
function interviewForm(leadId){
 const l=lookup('leads',leadId),i=db.interviews.find(x=>x.lead_id===leadId)||{},p=lookup('packages',i.package_id);
 if(!l)throw new Error('Interessado não encontrado.');
 const scheduledTeacher=(db.crm_appointments||[]).find(a=>a.lead_id===leadId&&a.state==='scheduled')?.teacher_id||'';
 const responsible=i.teacher_id||scheduledTeacher||'';
 const interviewer=i.interviewer_teacher_id||scheduledTeacher||i.teacher_id||'';
 const isDuo=i.kind==='dupla'||(!i.kind&&(p?.kind==='dupla'||l.kind==='dupla'||!!l.student2_name));
 const student2Name=i.student2_name||l.student2_name||'';
 const currentMode=i.enrollment_mode||(i.package_id?'package':(i.lessons_count?'custom':'package'));
 const titleName=isDuo&&student2Name?`${safe(l.name)} & ${safe(student2Name)}`:safe(l.name);
 const packageOptions=(duo)=>{
  const pool=db.packages.filter(x=>x.active&&(duo?x.kind==='dupla':x.kind!=='dupla'));
  return weeksOrCustom()+options(pool,i.package_id);
 };
 showModal(`<h2>Ficha inicial</h2><p class="modal-intro"><b>${titleName}</b> · condições da matrícula.</p><form id="interviewForm" data-id="${i.id||''}" data-lead="${leadId}"><div class="form-grid">
 <label class="field wide"><span>Modalidade da aula</span><select name="kind" id="interviewKind"><option value="individual" ${!isDuo?'selected':''}>Individual (1 aluno)</option><option value="dupla" ${isDuo?'selected':''}>Dupla (2 alunos no mesmo horário)</option></select></label>
 ${input('Nome do 1º aluno / lead','lead_name',l.name||'')}
 <div class="wide" id="interviewStudent2Field" style="${isDuo?'':'display:none'}">
  ${input('Nome do 2º aluno da dupla','student2_name',student2Name,'text',false)}
 </div>
 <div class="wide">
  ${input('Nome do responsável legal (se houver menor)','guardian_name',l.guardian_name||'','text',false)}
 </div>
 <label class="field wide"><span>Formato do plano</span><select name="enrollment_mode" id="interviewEnrollmentMode"><option value="package" ${currentMode==='package'?'selected':''}>Pacote cadastrado</option><option value="custom" ${currentMode==='custom'?'selected':''}>Pacote personalizado (saldo de aulas restantes)</option><option value="recurrence" ${currentMode==='recurrence'?'selected':''}>Recorrência até o fim do contrato</option></select></label>
 <label class="field"><span>Entrevistador</span><select name="interviewer_teacher_id" required><option value="">Selecione</option>${interviewerOptions(interviewer)}</select></label>
 <label class="field"><span>Professor responsável pelas aulas</span><select name="teacher_id" required><option value="">Selecione</option>${options(db.teachers.filter(t=>t.active!==false||t.id===responsible),responsible)}</select></label>
 ${input('Curso','course',i.course||'Inglês')}
 <label class="field wide" id="interviewPackageField" style="${currentMode==='package'?'':'display:none'}"><span>Pacote escolhido</span><select name="package_id" id="interviewPackage">${packageOptions(isDuo)}</select></label>
 ${input('Quantidade de aulas','lessons_count',i.lessons_count||p?.lessons_count||'','number')}${input('Aulas por semana','weekly_frequency',i.weekly_frequency||p?.weekly_frequency||'1','number')}
 ${input('Data de início','start_date',i.start_date||today(),'date')}${input('Data de término do contrato','end_date',i.end_date||'','date')}
 <div class="wide" id="calPickerHost">${calendar.getFormPicker(responsible,i.start_date||today(),false,i.calendar_slot_ids||[],true)}</div>
 ${financialSectionHTML({total:i.total_amount??p?.default_total??'',showExtenso:true,totalExtenso:i.total_extenso,installments:i.installments||'6',installmentAmount:i.installment_amount||'',firstInstallmentAmount:i.first_installment_amount||'',firstDueDate:i.first_due_date||today(),secondDueDate:i.second_due_date||'',hasCustomFirst:!!i.has_custom_first_installment,enrollmentMode:currentMode,discountAmount:i.discount_amount||'',discountUntil:i.discount_until||'',discountReason:i.discount_reason||''})}
 <label class="field"><span>Pagamento</span><select name="payment_method">${['Boleto','PIX','Transferência','Cartão'].map(x=>`<option ${x===i.payment_method?'selected':''}>${x}</option>`).join('')}</select></label>
 <div class="wide"><label class="field"><span>Observações internas</span><textarea name="notes">${safe(i.notes||'')}</textarea></label></div></div>
 
 <div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Salvar ficha inicial</button></div></form>`);

 const f=$('#interviewForm');
 applyEnrollmentModeUI(f,currentMode);
 updateInstallment(f);calendar.autoPreview(f);
}

// V5 - O provider pode mudar, mas o contrato segue pertencendo à escola.
const externalSignatureFor = id => db.external_signatures.find(e=>e.contract_id===id);
function externalSignatureTag(c){const e=externalSignatureFor(c.id);if(!e)return contractTag(c);if(!EXTERNAL_SIGNATURE_ENABLED)return `<span class="pill">Assinatura externa anterior · histórico</span>`;
 const labels={preparing:'Preparando envio',error:'Erro no envio',sent:'Aguardando assinatura',in_progress:'Em assinatura',completed:c.student_id?'Assinado · AssinAPI':'Assinado · cadastro pendente',declined:'Recusado',cancelled:'Cancelado',expired:'Expirado'};
 return `<span class="pill ${e.status==='completed'?'pill-signed':e.status==='sent'?'pill-sent':''}">${safe(labels[e.status]||e.status)}</span>`;
}
function contractActionsMenu(c){
 const e=externalSignatureFor(c.id),a=[];
 const opt=(action,label,kind='')=>a.push(`<button type="button" role="menuitem" data-action="${action}" data-id="${safe(c.id)}" class="contract-menu-item ${kind}">${safe(label)}</button>`);
 opt('previewContract','Visualizar prévia');
 const isOngoing=c.enrollment_origin==='ongoing';
 if(isOngoing){
  opt('adjustOngoingBalance','Ajustar saldo de aulas');
  if(c.pdf_url)opt('viewOriginalPdf','Abrir contrato original (PDF)');
  else opt('attachOriginalPdf','Anexar contrato original (PDF)');
 }
 if(e){
  // Contratos externos permanecem gravados, mas as acoes da API ficam escondidas.
 }else if(isPreexistingContract(c)||isOngoing){
  if(['draft','sent','pre_enrolled'].includes(c.status)){
   opt('activatePreexisting','Ativar matrícula (contrato em vigor)');
   opt('cancelPendingEnrollment','Cancelar matrícula','danger');
  }
 }else{
  if(['draft','sent'].includes(c.status)){opt('fillPreEnrollment','Preencher pré-matrícula');opt('sendContract','Gerar link de pré-matrícula');}
  if(['pre_enrolled','ready_manual'].includes(c.status)||(c.status==='signed'&&c.audit?.method==='manual_registry'))opt('manualDownload','Baixar contrato sem assinaturas (PDF)');
  if(c.status==='ready_manual')opt('manualConfirm','Marcar como assinado manualmente');
  if(['draft','sent','pre_enrolled','ready_manual'].includes(c.status))opt('cancelPendingEnrollment','Cancelar matrícula','danger');
  if(c.status==='signed'&&c.audit?.method!=='manual_registry'&&!isOngoing)opt('proof','Baixar cópia do registro anterior (HTML)');
 }
 if(c.status==='signed'){
  const schedCancel=scheduledCancellationDate(c);
  opt('contractAddendum','Registrar aditivo contratual');
  if(schedCancel)opt('manageScheduledCancellation','Alterar cancelamento agendado');
  opt('closeEnrollment','Cancelar / encerrar matrícula','danger');
 }
 if(canAdmin())opt('removeEnrollment','Excluir matrícula','danger');
 const chevron=typeof ico==='function'?ico('chevron',12):'<span aria-hidden="true">⌄</span>';return `<details class="contract-actions-dropdown"><summary class="table-action-btn" aria-label="Abrir ações da matrícula"><span>Ações</span> ${chevron}</summary><div class="contract-actions-popover" role="menu">${a.join('')}</div></details>`;
}
function attachOriginalPdfModal(contractId){
 const c=lookup('contracts',contractId);
 if(!c)return toast('Contrato não encontrado.',true);
 const st=lookup('students',c.student_id);
 showModal(`<div class="eyebrow">Documento do contrato</div>
  <h2>Anexar contrato original (PDF)</h2>
  <p class="modal-intro">Vincule o documento digitalizado ou PDF original firmado com <strong>${safe(st?.full_name||'Aluno')}</strong>.</p>
  <form id="attachOriginalPdfForm" data-contract="${safe(c.id)}">
   <div class="form-grid">
    <label class="field wide">
     <span>Arquivo PDF assinado (até 10 MB)</span>
     <input type="file" name="original_pdf_file" accept="application/pdf" required>
    </label>
   </div>
   <div class="form-footer">
    <button type="button" class="btn ghost" data-action="close">Cancelar</button>
    <button type="submit" class="btn">Salvar documento</button>
   </div>
  </form>`);
}
async function adjustOngoingBalanceModal(contractId){
 const c=lookup('contracts',contractId);
 if(!c)return toast('Contrato não encontrado.',true);
 const schedCancel=scheduledCancellationDate(c);
 if(schedCancel)return toast(`Esta matrícula tem cancelamento agendado para ${dateBR(schedCancel)}. Altere ou desfaça o cancelamento agendado antes.`,true);
 const st=lookup('students',c.student_id);
 const t=lookup('teachers',c.terms?.teacher_id);
 const currentRemaining=c.terms?.remaining_lessons??c.terms?.lessons_count;
 const curPolicy=(c.terms?.ongoing?.overflow_policy||c.terms?.overflow_policy)==='schedule_after_end'?'schedule_after_end':'to_reschedule';
 showModal(`<div class="eyebrow">Matrícula em andamento</div>
  <h2>Ajustar saldo de aulas</h2>
  <p class="modal-intro">Ajuste o saldo de aulas de <strong>${safe(st?.full_name||'Aluno')}</strong>. As aulas agendadas serão recalculadas na agenda do professor.</p>
  <form id="adjustBalanceForm" data-contract="${safe(c.id)}">
   <div class="form-grid">
    <div class="field"><span>Aluno</span><input type="text" value="${safe(st?.full_name||'')}" disabled></div>
    <div class="field"><span>Professor</span><input type="text" value="${safe(t?.name||c.terms?.teacher_name||'')}" disabled></div>
    <div class="field"><span>Saldo atual cadastrado</span><input type="number" value="${Number(currentRemaining)||0}" disabled></div>
    <label class="field"><span>Novo saldo de aulas restantes</span><input type="number" name="new_remaining" min="0" max="500" value="${Number(currentRemaining)||0}" required></label>
    <label class="field wide"><span>Se sobrarem aulas além do término do contrato (${dateBR(c.terms?.end_date)})</span>
     <select name="overflow_policy">
      <option value="to_reschedule" ${curPolicy==='to_reschedule'?'selected':''}>Deixar em A reagendar (sem data)</option>
      <option value="schedule_after_end" ${curPolicy==='schedule_after_end'?'selected':''}>Agendar após o término do contrato</option>
     </select>
    </label>
    <label class="field wide"><span>Motivo do ajuste</span><input type="text" name="reason" placeholder="Ex.: aluno apresentou comprovante de aulas anteriores" required></label>
   </div>
   <div id="adjustBalancePreviewBox" style="margin-top:12px"></div>
   <div class="form-footer">
    <button type="button" class="btn ghost" data-action="close">Cancelar</button>
    <button type="button" class="btn light" id="btnSimulateAdjust">Simular impacto</button>
    <button type="submit" class="btn" id="btnConfirmAdjust" style="display:none">Confirmar ajuste</button>
   </div>
  </form>`);
 const form=$('#adjustBalanceForm');
 const simBtn=$('#btnSimulateAdjust');
 const confirmBtn=$('#btnConfirmAdjust');
 const box=$('#adjustBalancePreviewBox');
 simBtn?.addEventListener('click',async ()=>{
  const newRem=Number(form.elements.new_remaining.value);
  const reason=form.elements.reason.value.trim();
  const ovPolicy=form.elements.overflow_policy?.value==='schedule_after_end'?'schedule_after_end':'to_reschedule';
  if(!reason){toast('Informe o motivo do ajuste.',true);form.elements.reason.focus();return;}
  try{
   box.innerHTML='<div class="muted small">Simulando ajuste no calendário...</div>';
   const {data,error}=await sb.rpc('adjust_ongoing_enrollment',{
    p_contract_id:c.id,
    p_data:{
     remaining_lessons:newRem,
     lessons_done_before:c.terms?.ongoing?.lessons_done_before||c.terms?.lessons_done_before||0,
     overflow_policy:ovPolicy
    },
    p_reason:reason,
    p_dry_run:true
   });
   if(error)throw error;
   box.innerHTML=`<div class="card" style="padding:12px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;font-size:13px">
    <div><strong>Impacto da alteração:</strong></div>
    <div>• Aulas futuras agendadas atualmente: <strong>${data.future_scheduled_count}</strong></div>
    <div>• Aulas que serão canceladas: <strong>${data.will_remove}</strong></div>
    <div>• Aulas novas que serão criadas: <strong>${data.will_add}</strong></div>
    <div>• Novo saldo de aulas: <strong>${data.new_remaining}</strong></div>
   </div>`;
   confirmBtn.style.display='';
  }catch(e){
   box.innerHTML=`<div class="onb-error">${safe(e.message||String(e))}</div>`;
  }
 });
}
function externalSignatureActions(c){if(!EXTERNAL_SIGNATURE_ENABLED)return '';const e=externalSignatureFor(c.id);return e?.status==='completed'?`<span class="pill ${e.backup_status==='saved'?'pill-signed':'pill-sent'}">${safe(e.backup_status==='saved'?'Backup salvo':e.backup_status==='error'?'Falha no backup':e.backup_status==='not_configured'?'Sem Drive':'Backup pendente')}</span>`:'';}
async function v5Request(functionName,payload){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Integrações externas desativadas nesta versão.');const {data,error}=await sb.functions.invoke(functionName,{body:payload});if(error){let msg=error.message;try{const info=await error.context?.json?.();if(info?.error)msg=info.error;}catch{}throw new Error(msg);}if(data?.error)throw new Error(data.error);return data;}
function externalSendForm(id){const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');if(externalSignatureFor(id))throw new Error('Este contrato já foi enviado à AssinAPI.');
 const student=c.student_snapshot||lookup('students',c.student_id)||{};const lead=lookup('leads',c.lead_id)||{};const guardian=c.kind==='menor';
 const name=guardian?student.guardian_name||lead.guardian_name||'':student.full_name||lead.name||'';
 const email=guardian?student.guardian_email||'':student.email||'';
 const cpf=guardian?student.guardian_cpf||'':student.cpf||'';
 showModal(`<div class="eyebrow">Campanella V5 · Assinatura externa</div><h2>Enviar contrato à AssinAPI</h2><p class="modal-intro">A plataforma coleta a assinatura e gera o PDF com evidências. O contrato fica vinculado somente a esta escola.</p><form id="externalSignForm" data-id="${safe(id)}" class="license-form">${input('Nome do signatário','name',name)}${input('E-mail para o link','email',email,'email')}${input('CPF do signatário (opcional no nível simples)','cpf',cpf,'text',false)}<p class="form-note">O PDF precisa estar integralmente preenchido antes do envio. Se ainda houver campos “A preencher”, finalize primeiro o cadastro do aluno no Campanella. Uma assinatura externa NÃO pode concluir automaticamente uma matrícula sem os dados do aluno.</p><label class="field"><span>Assinatura adicional da escola (opcional)</span><input type="text" name="school_name" placeholder="Nome do representante da escola"></label><label class="field"><span>E-mail do representante (opcional)</span><input type="email" name="school_email" placeholder="responsavel@escola.com.br"></label><div class="form-footer"><button class="btn ghost" type="button" data-action="close">Cancelar</button><button class="btn">Gerar PDF e enviar</button></div></form>`);
}

// Gera o contrato como PDF de texto vetorial; nao depende de screenshot do DOM.
async function contractPdfBase64(html){return generateContractPdf(html);}
async function externalPdfBase64(c){
 const student=c.student_snapshot||lookup('students',c.student_id)||{};
 // Do not send contracts containing unfilled personal fields; the final signed PDF is immutable.
 if(c.terms?.template_rules_version==='v5.2'){const check=validateConvertedTemplate(c.template_html,c.kind);if(!check.valid)throw new Error('Modelo de contrato inválido: '+check.issues[0]);}
 const html=renderContract({...c,owner_signature_png:null,signature_png:null},student).replace(/Assinatura da escola pendente|Assinatura do aluno após confirmação/gi,'Assinatura eletrônica registrada no certificado de evidências');
 if(/A preencher|\{\{[a-z0-9_]+\}\}/i.test(html))throw new Error('O contrato ainda possui campos não preenchidos. Complete os dados do aluno antes de enviar à AssinAPI.');
 return contractPdfBase64(html);
}
async function externalSend(f){const id=f.dataset.id,c=lookup('contracts',id);if(!c)throw new Error('Contrato indisponível.');
 const d=formData(f);const signers=[{name:d.name.trim(),email:d.email.trim(),cpf:d.cpf.trim()}];
 if(d.school_name.trim()||d.school_email.trim()){
  if(!d.school_name.trim()||!d.school_email.trim())throw new Error('Informe nome e e-mail do representante.');
  signers.push({name:d.school_name.trim(),email:d.school_email.trim()});
 }
 const pdfBase64=await externalPdfBase64(c);const result=await v5Request('contract-signing',{action:'send',contractId:id,pdfBase64,signers});
 closeModal();await refresh();toast('Solicitação enviada à AssinAPI; matrícula aguardando assinatura.');
 if(result.signingUrl)showModal(`<h2>Assinatura enviada</h2><p class="modal-intro">A AssinAPI enviou a solicitação. Este link é individual do primeiro signatário.</p><div class="link-field" id="externalGeneratedLink">${safe(result.signingUrl)}</div><div class="form-footer"><button class="btn ghost" data-action="close">Fechar</button><button class="btn" data-action="externalCopy" data-id="${safe(id)}">Copiar link</button></div>`);
}
async function externalDownload(id,type){const data=await v5Request('contract-signing',{action:'download',contractId:id,type});const bytes=Uint8Array.from(atob(data.contentBase64),c=>c.charCodeAt(0));
 const blob=new Blob([bytes],{type:'application/pdf'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;const contract=lookup('contracts',id),person=contract?.student_snapshot?.full_name||lookup('students',contract?.student_id)?.full_name||lookup('leads',contract?.lead_id)?.name||'Aluno';const name=String(person).normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g,'-').replace(/\s+/g,' ').trim().slice(0,180)||'Aluno';const date=String(externalSignatureFor(id)?.completed_at||new Date().toISOString()).slice(0,10);link.download=`Contrato - ${name} - ${date} - ${type==='certificate'?'evidencias':'assinado'}.pdf`;link.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
}

function manualContractHTML(c){
 let student=c.student_snapshot;
 if(c.kind==='dupla'){
  const s1=(student?.student1)||lookup('students',c.student_id)||{};
  const s2=(student?.student2)||(c.student2_id?lookup('students',c.student2_id):{});
  const signerIdx=c.signer_student_index||c.terms?.signer_student_index||1;
  student={...student,student1:s1,student2:s2,signer_student_index:signerIdx,full_name:`${s1.full_name||'Aluno 1'} & ${s2.full_name||'Aluno 2'}`};
  if(!s1.full_name||!s2.full_name)throw new Error('Informe o nome de ambos os alunos da dupla.');
 }else{
  student=student||lookup('students',c.student_id)||{};
  if(!student.full_name)throw new Error('Informe o nome completo do aluno.');
 }
 if(!isPreexistingContract(c) && c.terms?.template_rules_version==='v5.2'){
  const report=validateConvertedTemplate(c.template_html,c.kind);
  if(!report.valid)throw new Error('Modelo DOCX inválido: '+report.issues[0]);
 }
 const html=renderContract({...c,owner_signature_png:null,signature_png:null,manualUnsigned:true,signed_at:null},student,{unsigned:true});
 return html;
}
async function downloadManualContract(id){
 const c=lookup('contracts',id);
 if(!c||!(['pre_enrolled','ready_manual'].includes(c.status)||(c.status==='signed'&&c.audit?.method==='manual_registry'))||externalSignatureFor(id))throw new Error('Documento manual indisponível.');
 const html=manualContractHTML(c),base64=await contractPdfBase64(html);
 const bytes=Uint8Array.from(atob(base64),x=>x.charCodeAt(0));
 if(bytes.length<1000||new TextDecoder().decode(bytes.subarray(0,5))!=='%PDF-')throw new Error('A geração do PDF falhou. Não é possível marcar o contrato como pronto.');
 const blob=new Blob([bytes],{type:'application/pdf'}),url=URL.createObjectURL(blob),a=document.createElement('a');
 const s=c.student_snapshot||lookup('students',c.student_id)||{},label=(s.full_name||'Aluno').replace(/[\\/:*?"<>|\x00-\x1f]/g,'-').trim().slice(0,180);
 a.href=url;a.download=`Contrato - ${label} - ${today()} - para assinatura.pdf`;a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);
 if(c.status==='pre_enrolled'){
  const {error}=await sb.rpc('prepare_manual_contract',{p_contract_id:c.id});
  if(error){
   await save('contracts',{status:'ready_manual'},c.id);
  }
  c.status='ready_manual';
  render();
  await refresh();toast('PDF gerado sem assinaturas. O contrato aguarda confirmação manual.');
 }else toast('PDF sem assinaturas baixado.');
}
async function activatePreexisting(id){
 const c=lookup('contracts',id);
 if(!c)throw new Error('Contrato não encontrado.');
 if(!await window.campanellaConfirm(`Ativar imediatamente esta matrícula com base no contrato preexistente (em vigor até ${dateBR(c.terms?.end_date)})?`,'Ativar contrato preexistente','Ativar agora'))return;
 startBusy('Ativando matrícula preexistente...');
 try{
  const {error:rpcErr}=await sb.rpc('activate_preexisting_contract',{p_contract_id:id});
  if(rpcErr){
   console.warn('Fallback activate_preexisting_contract:', rpcErr);
   let studentId=c.student_id;
   if(!studentId&&c.lead_id){
    const l=lookup('leads',c.lead_id);
    let s=db.students.find(x=>x.lead_id===c.lead_id);
    if(!s&&l){
     s=await save('students',{lead_id:c.lead_id,full_name:l.name||'Aluno',phone:l.phone||null,guardian_name:l.guardian_name||null,is_minor:(c.kind==='menor')});
    }
    if(s)studentId=s.id;
   }
   const isDuo=c.kind==='dupla';
   let student2Id=c.student2_id;
   if(isDuo&&!student2Id&&c.lead_id){
    const l=lookup('leads',c.lead_id),i=db.interviews.find(v=>v.lead_id===c.lead_id);
    const s2Name=i?.student2_name||l?.student2_name||'Aluno 2';
    const s2=await save('students',{full_name:s2Name,guardian_name:l?.guardian_name||null,is_minor:false});
    student2Id=s2.id;
   }
   await save('contracts',{status:'signed',student_id:studentId||c.student_id,student2_id:isDuo?(student2Id||c.student2_id):null,audit:{method:isDuo?'preexisting_interview_duo':'preexisting_interview',signature:'physical_prior',activated_by:ui.user.id}},c.id);
   if(c.lead_id)await save('leads',{status:'convertido',crm_stage:'matriculado'},c.lead_id);
   if(c.interview_id)await save('interviews',{pipeline_status:'enrolled'},c.interview_id);
  }
  closeModal();
  await waitAndRefreshAfterActivation(c.student_id,c.id);
  toast(`Matrícula ativada com sucesso! Contrato preexistente em vigor até ${dateBR(c.terms?.end_date)}.`);
 }finally{
  finishBusy();
 }
}

async function confirmManualSignatureUI(){
 return new Promise(resolve=>{
  const dialog=document.getElementById('modal');let settled=false;
  const done=v=>{if(settled)return;settled=true;dialog.removeEventListener('close',cancel);if(dialog.open)closeModal();resolve(v);};
  const cancel=()=>done(false);
  showModal(`<div class="eyebrow">Controle de contratos</div><h2>Registrar assinatura manual?</h2><p class="modal-intro">Confirme somente depois de obter o contrato realmente assinado fora do Campanella.</p><div class="notice">Esse registro é uma declaração administrativa. O sistema não autentica as assinaturas, não certifica o documento e não armazena uma versão assinada automaticamente.</div><div class="form-footer"><button type="button" class="btn ghost" id="manualNo">Voltar</button><button type="button" class="btn" id="manualYes">Confirmar registro manual</button></div>`);
  dialog.addEventListener('close',cancel,{once:true});
  document.getElementById('manualNo').addEventListener('click',()=>done(false),{once:true});
  document.getElementById('manualYes').addEventListener('click',()=>done(true),{once:true});
 });
}
async function confirmManualContract(id){
 const c=lookup('contracts',id);if(!c||c.status!=='ready_manual')throw new Error('Gere o PDF primeiro.');
 if(!await confirmManualSignatureUI())return;
 const {error}=await sb.rpc('confirm_manual_contract',{p_contract_id:id});if(error)throw error;
 await waitAndRefreshAfterActivation(c.student_id,c.id);toast('Assinatura registrada manualmente no controle da escola.');
}

function schoolSignatureModal(){if(!canAdmin())throw new Error('Apenas administradores podem configurar a assinatura.');const settings=db.school_settings[0]||{},pending=!!currentSchool().deletion_requested_at;showModal(`<div class="eyebrow">Serviços e contratos</div><h2>Assinatura da escola</h2><p class="modal-intro">Defina o responsável e a imagem de assinatura utilizada nos contratos da unidade.</p><form id="ownerForm" class="license-form">${input('Nome do responsável pela assinatura','owner_name',settings.owner_name||'')}<label class="field"><span>Assinatura PNG/JPG (até 90 KB)</span><input type="file" name="signature_file" accept="image/png,image/jpeg"></label><div class="signature-preview">${settings.owner_signature_png?`<img src="${safe(settings.owner_signature_png)}" alt="Assinatura cadastrada">`:'<span>Nenhuma assinatura cadastrada.</span>'}</div><div class="form-footer"><button class="btn" ${pending||!ui.licenseActive?'disabled':''}>Salvar assinatura</button></div></form>`);}
function studentImportModal(){if(!canAdmin()||!ui.licenseActive)throw new Error('Importação indisponível para esta escola.');ui.page='settings-import';return render();}
function legacyStudentImportModal(){showModal(`<div class="eyebrow">Alunos</div><h2>Importar alunos via CSV</h2><p class="modal-intro">Importe até 200 alunos de uma vez. Confira o modelo para preencher as colunas corretamente.</p><a class="btn light" href="./modelo_importacao_alunos.csv" download>Baixar modelo CSV</a><form id="csvForm" class="license-form" style="margin-top:20px"><label class="field"><span>Arquivo CSV (até 300 KB)</span><input type="file" name="csv_file" accept=".csv,text/csv" required></label><div class="form-footer"><button class="btn" type="submit">Importar alunos</button></div></form><div id="csvResults"></div>`);}

function teacherActionsMenu(t){
 const items=[];
 const opt=(action,label,kind='')=>items.push(`<button type="button" role="menuitem" data-action="${action}" data-id="${safe(t.id)}" class="contract-menu-item ${kind}">${safe(label)}</button>`);
 opt('editTeacher','Editar');
 if(t.active!==false&&t.email){
  if(calendar.hasAccess(t.id))opt('calRevokeTeacher','Revogar acesso à agenda');
  else opt('calInviteTeacher','Convidar para agenda');
 }
 opt('teacherToggle',t.active!==false?'Desativar':'Reativar');
 opt('teacherRemove','Excluir','danger');
 const chevron=typeof ico==='function'?ico('chevron',12):'<span aria-hidden="true">⌄</span>';return `<details class="contract-actions-dropdown"><summary class="table-action-btn" aria-label="Abrir ações do professor"><span>Ações</span> ${chevron}</summary><div class="contract-actions-popover" role="menu">${items.join('')}</div></details>`;
}
function contractsView(){
 const list=db.contracts.filter(c=>{
  if(ui.contractTab==='closed'&&!['closed','superseded'].includes(c.status))return false;
  if(ui.contractTab==='canceled'&&c.status!=='void')return false;
  if(ui.contractTab==='current'&&['closed','superseded','void'].includes(c.status))return false;
  const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null,l=lookup('leads',c.lead_id);
  const state=enrollmentState(c),displayStatus=state||c.status;
  const text=[s?.full_name,s2?.full_name,l?.name,c.terms?.package_name,c.terms?.course].join(' ').toLowerCase();
  if(ui.search&&!text.includes(ui.search))return false;
  if(ui.contractTab==='current'&&ui.contractStatus!=='all'&&ui.contractStatus!==displayStatus)return false;
  const remaining=diffDays(c.terms?.end_date||'');
  return ui.expiry==='all'||ui.expiry==='expired'&&remaining<0||ui.expiry!=='expired'&&remaining>=0&&remaining<=Number(ui.expiry);
 });
 const tabs=[['current','Em andamento'],['closed','Encerrados'],['canceled','Cancelados']];
 return `${heading('Serviços e contratos','Contratos','Pré-matrículas, contratos para assinatura física e histórico preservado.')}
 <section class="panel"><div class="panel-head panel-controls"><div class="tabs" role="group" aria-label="Estado dos contratos">${tabs.map(([id,label])=>`<button class="btn ${ui.contractTab===id?'':'light'}" data-action="contractTab" data-tab="${id}">${label}</button>`).join('')}</div><div class="toolbar"><input class="search" id="search" placeholder="Buscar nome, curso ou pacote" value="${safe(ui.search)}">${ui.contractTab==='current'?`<label class="small">Situação <select id="contractFilter">${[['all','Todas'],['draft','A preparar'],['sent','Aguardando pré-matrícula'],['pre_enrolled','Pré-matrícula feita'],['ready_manual','Contrato gerado'],['active','Ativo'],['expired','Expirado']].map(([v,n])=>`<option value="${v}" ${ui.contractStatus===v?'selected':''}>${n}</option>`).join('')}</select></label>`:''}<label class="small">Vencimento <select id="expiryFilter"><option value="all">Todos</option>${[7,15,30,60,90].map(n=>`<option value="${n}" ${ui.expiry==n?'selected':''}>Até ${n} dias</option>`).join('')}<option value="expired" ${ui.expiry==='expired'?'selected':''}>Expirados</option></select></label></div></div>${table(['Aluno / lead','Modelo','Vigência','Estado','Ações'],list.map(c=>{
   const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
   const isOngoing=c.enrollment_origin==='ongoing'||!!c.terms?.ongoing;
   const ongoingBadge=isOngoing?' <span class="pill pill-signed" style="margin-left:4px;background:#e0e7ff;color:#3730a3;border-color:#c7d2fe">Em andamento</span>':'';
   const nameLabel=c.kind==='dupla'?`<b>${safe(s?.full_name||'Aluno 1')} & ${safe(s2?.full_name||'Aluno 2')}</b> <span class="pill pill-signed" style="margin-left:4px">Dupla</span>${ongoingBadge}`:`<b>${safe(s?.full_name||lookup('leads',c.lead_id)?.name||'—')}</b>${ongoingBadge}`;
   return row([nameLabel,safe(lookup('contract_types',c.contract_type_id)?.name||c.kind),`${dateBR(c.terms?.start_date)} — ${dateBR(c.terms?.end_date)}`,externalSignatureTag(c)+(externalSignatureActions(c)?`<div class="contract-backup-status">${externalSignatureActions(c)}</div>`:''),`<div class="actions actions-right">${contractActionsMenu(c)}</div>`]);
 }),'Nenhum contrato nesta aba.')}</section>`;
}

function contractForm(leadId){
 const l=lookup('leads',leadId),i=db.interviews.find(x=>x.lead_id===leadId),p=lookup('packages',i?.package_id);
 if(!i){toast('Preencha a ficha inicial antes de matricular.',true);return;}
 if(db.contracts.some(c=>c.interview_id===i.id&&c.status!=='void')){toast('Já existe um contrato para esta ficha.',true);return;}
 const isDuo=p?.kind==='dupla'||i?.kind==='dupla'||l.kind==='dupla'||!!l.student2_name;
 const kind=isDuo?'dupla':(l.guardian_name?'menor':'individual');
 const titleName=isDuo&&(i.student2_name||l.student2_name)?`${safe(l.name)} & ${safe(i.student2_name||l.student2_name)}`:safe(l.name);
 showModal(`<h2>Iniciar pré-matrícula</h2><p class="modal-intro">${titleName} · ${safe(i.course||'Inglês')} · ${safe(p?.name||'Personalizado')}</p><form id="contractForm" data-lead="${leadId}" data-kind="${kind}" data-weekly-frequency="${Number(i.weekly_frequency||p?.weekly_frequency||1)}" data-original-slots="${safe((i.calendar_slot_ids||[]).join(','))}"><div class="detail-grid"><div class="detail-item"><span>Vigência</span><strong>${dateBR(i.start_date)} a ${dateBR(i.end_date)}</strong></div><div class="detail-item"><span>Valor total</span><strong>${money(i.total_amount)}</strong></div></div><div class="schedule-highlight"><b>Professor responsável</b><p>${safe(lookup('teachers',i.teacher_id)?.name||'—')}</p></div><div class="form-grid" style="margin-top:18px"><label class="field wide"><span>Modelo do contrato</span><select name="type_option" id="contractType" required>${contractOptions(kind,p?.id)}</select></label></div><div id="calPickerHost">${calendar.getFormPicker(i.teacher_id,i.start_date,true,i.calendar_slot_ids||[])}</div><div id="contractExtraFields"></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Criar contrato</button></div></form>`);renderContractExtra();calendar.autoPreview($('#contractForm'));
}
function previewContract(id){const c=lookup('contracts',id);if(!c)return;
 let s=c.student_snapshot||lookup('students',c.student_id)||{};
 if(c.kind==='dupla'){
  const s1=(s?.student1)||lookup('students',c.student_id)||{};
  const s2=(s?.student2)||(c.student2_id?lookup('students',c.student2_id):{});
  const signerIdx=c.signer_student_index||c.terms?.signer_student_index||1;
  s={...s,student1:s1,student2:s2,signer_student_index:signerIdx,full_name:`${s1.full_name||'Aluno 1'} & ${s2.full_name||'Aluno 2'}`};
 }
 const isOngoing=c.enrollment_origin==='ongoing';
 const preexisting=isOngoing||isPreexistingContract(c);
 let html=c.signed_document_html||(isOngoing
    ? `<article class="legal-document"><h2>Matrícula em Andamento</h2><div class="notice" style="margin:20px 0"><p><strong>Matrícula migrada/implantada no Campanella</strong></p><p>Este contrato foi firmado originalmente em <b>${dateBR(c.terms?.start_date)}</b> com término previsto em <b>${dateBR(c.terms?.end_date)}</b>. O agendamento no sistema iniciou em <b>${dateBR(c.schedule_from_date||c.onboarded_at||c.terms?.start_date)}</b> com saldo restante de <b>${c.terms?.remaining_lessons??c.terms?.lessons_count}</b> aula(s).</p></div><div class="detail-grid" style="margin-top:20px"><div class="detail-item"><span>Aluno</span><strong>${safe(s.full_name)}</strong></div><div class="detail-item"><span>Professor</span><strong>${safe(lookup('teachers',c.terms?.teacher_id)?.name||c.terms?.teacher_name||'—')}</strong></div><div class="detail-item"><span>Vigência original</span><strong>${dateBR(c.terms?.start_date)} até ${dateBR(c.terms?.end_date)}</strong></div><div class="detail-item"><span>Total contratado</span><strong>${c.terms?.lessons_count} aulas</strong></div><div class="detail-item"><span>Realizadas antes</span><strong>${c.terms?.ongoing?.lessons_done_before ?? c.terms?.lessons_done_before ?? c.lessons_done_before ?? 0} aulas</strong></div><div class="detail-item"><span>Saldo no sistema</span><strong>${c.terms?.remaining_lessons??c.terms?.lessons_count} aulas</strong></div><div class="detail-item"><span>Destino de aulas excedentes</span><strong>${safe(formatOverflowPolicyLabel(c.terms?.ongoing?.overflow_policy||c.terms?.overflow_policy))}</strong></div></div>${c.pdf_url?`<div style="margin-top:20px"><a href="${safe(c.pdf_url)}" target="_blank" rel="noopener noreferrer" class="btn light">Abrir documento original anexado (PDF)</a></div>`:''}</article>`
   : (preexisting
   ? `<article class="legal-document"><h2>Contrato Preexistente</h2><div class="notice" style="margin:20px 0"><p><strong>Matrícula migrada de contrato anterior</strong></p><p>O documento físico/externo foi firmado diretamente com a escola e não necessita de assinatura digital pelo Campanella.</p></div><div class="detail-grid" style="margin-top:20px"><div class="detail-item"><span>Aluno</span><strong>${safe(s.full_name)}</strong></div><div class="detail-item"><span>Professor</span><strong>${safe(lookup('teachers',c.terms?.teacher_id)?.name||c.terms?.teacher_name||'—')}</strong></div><div class="detail-item"><span>Vigência</span><strong>${dateBR(c.terms?.start_date)} até ${dateBR(c.terms?.end_date)}</strong></div><div class="detail-item"><span>Total de aulas</span><strong>${c.terms?.lessons_count} aulas</strong></div></div></article>`
   : `<article class="legal-document">${renderContract(externalSignatureFor(c.id)?c:{...c,manualUnsigned:true,signed_at:null},s,{unsigned:!externalSignatureFor(c.id)})}</article>`));
 showModal(`<h2>Contrato · ${isOngoing?'Matrícula em andamento':preexisting?'Contrato preexistente':c.status==='signed'?(enrollmentState(c)==='expired'?'Expirado':'Ativo'):c.status==='void'?'Cancelado':c.status==='closed'?'Encerrado':c.status==='pre_enrolled'?'Pré-matrícula feita':c.status==='ready_manual'?'Aguardando assinatura manual':safe(c.status)}</h2><p class="modal-intro">${dateBR(c.terms?.start_date)} até ${dateBR(c.terms?.end_date)} · ${isOngoing?'Implantação':preexisting?'Contrato preexistente':safe(c.template_version)}</p><iframe class="doc-frame" sandbox srcdoc="${safe(docFrame(html))}" title="Visualização do contrato"></iframe>${c.signed_hash?`<p class="small muted">SHA-256: ${safe(c.signed_hash)}</p>`:''}<p class="form-note" style="margin-top:14px">${isOngoing?'Contrato firmado antes da implantação no sistema. As aulas foram agendadas a partir da data de corte.':preexisting?'Contrato firmado diretamente com a escola fora da plataforma. Documento digital dispensado.':'Esta tela apresenta uma prévia em HTML. Esta prévia não é comprovante de assinatura. Contratos manuais exigem assinatura fora do Campanella e confirmação administrativa.'}</p><div class="form-footer"><button class="btn ghost" data-action="close">Fechar</button>${c.pdf_url?`<a href="${safe(c.pdf_url)}" target="_blank" rel="noopener noreferrer" class="btn light">Abrir PDF original</a>`:''}${isOngoing&&c.status==='signed'?`<button class="btn" data-action="adjustOngoingBalance" data-id="${c.id}">Ajustar saldo</button>`:''}${preexisting?'':(externalSignatureFor(id)?.status==='completed'?`<span class="small muted">Registro eletrônico anterior preservado (integração suspensa).</span>`:`<button class="btn" data-action="manualDownload" data-id="${id}" ${(['pre_enrolled','ready_manual'].includes(c.status)||c.audit?.method==='manual_registry')?'':'disabled'}>Baixar PDF sem assinaturas</button>`)}</div>`);
}

function docFrame(html){return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html{overflow-wrap:anywhere}body{padding:28px;font:13px/1.6 Georgia,serif;color:#20292a}h2{text-align:center;font-size:17px}h3{text-align:center;font-size:14px;background:#eee;padding:5px;margin-top:25px}p{margin:10px 0;text-align:justify}table{max-width:100%;width:100%;overflow-wrap:anywhere}img{max-width:100%;height:auto}@media(max-width:650px){body{padding:14px;font-size:13px}table{font-size:11px}}.signature-summary{border-top:1px solid #aaa;padding-top:18px;margin-top:25px}.signature-summary img{max-width:300px;max-height:140px}</style></head><body>${html}</body></html>`}
function studentsView(){
 const list=db.contracts.filter(c=>{
  if(!c.student_id)return false;
  const st=enrollmentState(c);
  const isPendingManual=['pre_enrolled','ready_manual'].includes(c.status);
  if(ui.enrollmentTab==='closed')return st==='closed';
  return (st&&st!=='closed'&&st!=='cancelled')||isPendingManual;
 }).filter(c=>{
  const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
  const text=[s?.full_name,s?.email,s2?.full_name,s2?.email,c.terms?.package_name,c.terms?.course].join(' ').toLowerCase();
  if(ui.search&&!text.includes(ui.search))return false;
  const remaining=diffDays(c.terms?.end_date||'');return ui.expiry==='all'||ui.expiry==='expired'&&remaining<0||ui.expiry!=='expired'&&remaining>=0&&remaining<=+ui.expiry;
 });
 return `${heading('Gestão contratual','Matrículas','Acompanhe vigência, vencimento e rematrícula dos alunos.')}
 <section class="panel"><div class="panel-head panel-controls"><div class="tabs"><button class="btn ${ui.enrollmentTab==='current'?'':'light'}" data-action="enrollmentTab" data-tab="current">Ativas e expiradas</button><button class="btn ${ui.enrollmentTab==='closed'?'':'light'}" data-action="enrollmentTab" data-tab="closed">Encerradas</button></div><div class="toolbar"><input id="search" class="search" placeholder="Buscar aluno, pacote ou curso" value="${safe(ui.search)}"><label class="small">Vencimento <select id="expiryFilter"><option value="all">Todos</option>${[7,15,30,60,90].map(n=>`<option value="${n}" ${ui.expiry==n?'selected':''}>Próximos ${n} dias</option>`).join('')}<option value="expired" ${ui.expiry==='expired'?'selected':''}>Expirados</option></select></label></div></div>${table(['Aluno','Pacote','Vigência','Matrícula','Ações'],list.map(c=>{
   const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
   const isOngoing=c.enrollment_origin==='ongoing'||!!c.terms?.ongoing;
   const ongoingBadge=isOngoing?' <span class="pill pill-signed" style="margin-left:4px;background:#e0e7ff;color:#3730a3;border-color:#c7d2fe">Em andamento</span>':'';
   const nameLabel=c.kind==='dupla'?`<b>${safe(s?.full_name)} & ${safe(s2?.full_name||'2º Aluno')}</b> <span class="pill pill-signed" style="margin-left:4px">Dupla</span>${ongoingBadge}`:`<b>${safe(s?.full_name)}</b>${ongoingBadge}`;
   const statusCell=enrollmentState(c)?enrollmentTag(c):contractTag(c);
   return row([nameLabel,safe(c.terms?.package_name||'Personalizado'),`${dateBR(c.terms?.start_date)} — ${dateBR(c.terms?.end_date)}`,statusCell,`${(()=>{
  const canRenew=['signed','closed','superseded'].includes(c.status);
  const canClose=c.status==='signed';
  const schedCancel=canClose?scheduledCancellationDate(c):'';
  const canCancelPending=['draft','sent','pre_enrolled','ready_manual'].includes(c.status);
  return `<div class="actions actions-right"><button class="table-action-btn" data-action="studentDetail" data-id="${s?.id}">${ico('profile',13)} <span>Ver perfil</span></button><details class="contract-actions-dropdown"><summary class="table-action-btn" aria-label="Mais ações"><span>Ações</span> ${ico('chevron',11)}</summary><div class="contract-actions-popover" role="menu">${['pre_enrolled','ready_manual'].includes(c.status)?`<button class="contract-menu-item" type="button" role="menuitem" data-action="manualDownload" data-id="${c.id}">Baixar contrato (PDF)</button>`:''}${c.status==='ready_manual'?`<button class="contract-menu-item" type="button" role="menuitem" data-action="manualConfirm" data-id="${c.id}">Marcar como assinado manualmente</button>`:''}${canRenew?`<button class="contract-menu-item" type="button" role="menuitem" data-action="renew" data-id="${c.id}">${ico('restore',14)} Rematricular</button>`:''}${isOngoing&&c.status==='signed'?`<button class="contract-menu-item" type="button" role="menuitem" data-action="adjustOngoingBalance" data-id="${c.id}">Ajustar saldo</button>`:''}${c.status==='signed'?`<button class="contract-menu-item" type="button" role="menuitem" data-action="contractAddendum" data-id="${c.id}">Registrar aditivo</button>`:''}${schedCancel?`<button class="contract-menu-item" type="button" role="menuitem" data-action="manageScheduledCancellation" data-id="${c.id}">Alterar cancelamento agendado</button>`:''}${canClose?`<button class="contract-menu-item danger" type="button" role="menuitem" data-action="closeEnrollment" data-id="${c.id}">${ico('trash',14)} Cancelar / encerrar matrícula</button>`:''}${canCancelPending?`<button class="contract-menu-item danger" type="button" role="menuitem" data-action="cancelPendingEnrollment" data-id="${c.id}">${ico('trash',14)} Cancelar matrícula</button>`:''}${canAdmin()?`<button class="contract-menu-item danger" type="button" role="menuitem" data-action="removeEnrollment" data-id="${c.id}">${ico('trash',14)} Excluir matrícula</button>`:''}</div></details></div>`;
})()}`]);}),'Nenhuma matrícula neste filtro.')}</section>`;
}

async function studentDetail(id,opts={}){
 const s=lookup('students',id);if(!s)throw new Error('Aluno não encontrado.');
 const origin=ui.page==='student-profile'?(ui.studentReturnPage||'directory'):ui.page;
 const changedStudent=ui.studentId!==id;
 // Perfil é uma pagina: nunca mostrar os dados do aluno em um modal.
 closeModal();
 ui.studentReturnPage=origin;ui.studentId=id;ui.page='student-profile';ui.search='';
 if(opts?.tab)calendar.setProfileTab?.(opts.tab);
 else if(changedStudent)calendar.setProfileTab?.('sobre');
 if(changedStudent||calendar.getStudentProfileError?.())render();
 try{
  await calendar.openStudent(id,false);
 }catch(err){
  if(ui.page==='student-profile'&&ui.studentId===id)render();
  return;
 }
 if(ui.page==='student-profile'&&ui.studentId===id)render();
}
function studentProfilePage(){
 const s=lookup('students',ui.studentId);if(!s)return '<section class="panel"><p>Aluno não encontrado.</p></section>';
 const profileErr=calendar.getStudentProfileError?.();
 if(profileErr){
  return `<section class="panel cal-section" style="padding:28px;text-align:center;"><p style="color:#b91c1c;font-weight:600;margin-bottom:8px">Não foi possível carregar o perfil de <strong>${safe(s.full_name)}</strong>.</p><p class="muted" style="margin-bottom:16px">${safe(profileErr)}</p><button type="button" class="btn" data-action="retryStudentProfile">Tentar de novo</button></section>`;
 }
 // D72: evita flash do perfil do aluno anterior enquanto o perfil atual carrega
 const loadedId=calendar.getStudentProfileId?.();
 if(!loadedId||loadedId!==s.id){
  return `<section class="panel cal-section" style="padding:28px;text-align:center;"><p class="muted">Carregando perfil de <strong>${safe(s.full_name)}</strong>…</p></section>`;
 }
 const all=db.contracts.filter(c=>c.student_id===s.id||c.student2_id===s.id).sort((a,b)=>b.created_at.localeCompare(a.created_at));
 const latest=all.find(c=>c.status==='signed')||all[0];
 const curTeacher=s.calendar_teacher_id||latest?.terms?.teacher_id;
 const isMinor=Boolean(s.is_minor||s.guardian_name||s.guardian_cpf);
 const formatCEP=v=>{if(!v)return '';const d=onlyDigits(v);return d.length===8?`${d.slice(0,5)}-${d.slice(5)}`:v;};
 const info=(label,value)=>`<div class="detail-item"><span>${safe(label)}</span><strong>${safe(value??'—')}</strong></div>`;
 const registration=`<section class="panel cal-section cal-profile-registration"><div class="panel-head"><h2>Dados cadastrais</h2><div class="actions"><button class="btn mini light" type="button" data-action="editStudent" data-id="${s.id}">${ico('profile',14)} Editar dados</button><button class="btn mini danger" type="button" data-action="removeStudent" data-id="${s.id}">${ico('trash',14)} Excluir aluno</button></div></div><div class="profile-grid">${info('Aluno',s.full_name)}${info('Professor responsável',lookup('teachers',curTeacher)?.name||'Não definido')}${info('E-mail',s.email)}${info('Telefone',s.phone)}${info('Nascimento',dateBR(s.birth_date))}${info('CPF',s.cpf)}${info('CEP',s.cep?formatCEP(s.cep):'—')}${info('Endereço',s.address)}${isMinor?info('Responsável',s.guardian_name)+info('CPF responsável',s.guardian_cpf)+info('Telefone responsável',s.guardian_phone)+info('E-mail responsável',s.guardian_email)+(s.guardian_cep?info('CEP responsável',formatCEP(s.guardian_cep)):'')+(s.guardian_address?info('Endereço responsável',s.guardian_address):''):''}</div></section>`;
 const contracts=all.map(c=>{
  const isPre=isPreexistingContract(c);
  const isOngoing=c.enrollment_origin==='ongoing'||!!c.terms?.ongoing;
  const isDuo=c.kind==='dupla';
  const partnerId=isDuo?(c.student_id===s.id?c.student2_id:c.student_id):null;
  const partner=partnerId?lookup('students',partnerId):null;
  const duoBadge=isDuo?`<span class="pill pill-signed" style="margin-left:6px">Dupla com ${safe(partner?.full_name||'2º Aluno')}</span>`:'';
  const ongoingBadge=isOngoing?`<span class="pill pill-signed" style="margin-left:6px;background:#e0e7ff;color:#3730a3;border-color:#c7d2fe">Em andamento</span>`:'';
  const addendums=Array.isArray(c.terms?.addendums)?c.terms.addendums:[];
  const addendumNote=addendums.length?`<div class="small muted" style="margin-top:4px">Aditivo(s): ${addendums.map(a=>`${safe(a.reason||'Alteração contratual')} (${dateBR(a.date)})`).join(' · ')}</div>`:'';
  const enr=enrollmentForContract(c);
  const cancelReason=enr?.closure_reason||c.closure_reason||c.terms?.cancellation_reason||'';
  const cancelEff=enr?.cancellation_effective_date||c.terms?.cancellation_effective_date||c.terms?.end_date;
  const cancelNote=cancelReason?`<div class="small muted" style="margin-top:4px">Observação do encerramento: ${safe(cancelReason)} (${dateBR(cancelEff)})</div>`:'';
  const canRenew=['signed','closed','superseded'].includes(c.status);
  return `<div class="cal-lesson-row"><div class="cal-lesson-main"><strong>${safe(c.terms?.package_name||'Contrato')} · ${safe(c.terms?.course||'Aulas')} ${isPre&&!isOngoing?'<span class="pill pill-signed" style="margin-left:6px">Contrato preexistente</span>':''}${ongoingBadge}${duoBadge} ${enrollmentState(c)?enrollmentTag(c):contractTag(c)}</strong><small>${dateBR(c.terms?.start_date)} a ${dateBR(c.terms?.end_date)} · ${money(c.terms?.total_amount)} · ${safe(lookup('teachers',c.terms?.teacher_id)?.name||'')}</small>${addendumNote}${cancelNote}</div><div class="cal-lesson-actions">${contractActionsMenu(c)}${canRenew?`<button class="table-action-btn primary" data-action="renew" data-id="${c.id}">${ico('restore',13)} <span>Rematricular</span></button>`:''}</div></div>`;
 }).join('')||'<p class="muted">Sem contratos.</p>';
 return calendar.studentProfileView(true,{registration,contractCount:all.length,contracts:contracts+`<div class="form-footer" style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn" data-action="manualEnrollment" data-id="${s.id}">Criar matrícula</button><button class="btn light" data-action="manualOngoingEnrollment" data-id="${s.id}">Cadastrar matrícula em andamento</button></div>`});
}

function computeNextRenewalStartDate(prevEndDate, schedule=[], slotIds=[]){
 const base=prevEndDate&&prevEndDate>=today()?addDays(prevEndDate,1):today();
 const weekdays=new Set();
 (schedule||[]).forEach(x=>{if(Number.isInteger(Number(x.day)))weekdays.add(Number(x.day));});
 (slotIds||[]).forEach(id=>{const sl=(calendar.data()?.slots||[]).find(x=>x.id===id);if(sl&&Number.isInteger(Number(sl.weekday)))weekdays.add(Number(sl.weekday));});
 if(!weekdays.size)return base;
 for(let offset=0;offset<14;offset++){
  const cand=addDays(base,offset);
  const d=new Date(cand+'T12:00:00');
  if(!Number.isNaN(d.getTime())&&weekdays.has(d.getDay()))return cand;
 }
 return base;
}
function computeNextRenewalDueDate(prevFirstDueDate, nextStartDate){
 if(!prevFirstDueDate||!/^\d{4}-\d{2}-\d{2}$/.test(prevFirstDueDate))return nextStartDate;
 const billingDay=Number(prevFirstDueDate.slice(8,10));
 if(!billingDay||billingDay<1||billingDay>31)return nextStartDate;
 const ref=new Date((nextStartDate||today())+'T12:00:00');
 if(Number.isNaN(ref.getTime()))return nextStartDate;
 let year=ref.getFullYear(),month=ref.getMonth();
 const maxDayInMonth=(y,m)=>new Date(y,m+1,0).getDate();
 let candidate=new Date(year,month,Math.min(billingDay,maxDayInMonth(year,month)),12,0,0);
 if(candidate<ref){
  month+=1;
  if(month>11){month=0;year+=1;}
  candidate=new Date(year,month,Math.min(billingDay,maxDayInMonth(year,month)),12,0,0);
 }
 return candidate.toISOString().slice(0,10);
}
function renewForm(id){
 const original=lookup('contracts',id),s=lookup('students',original?.student_id);if(!s)return toast('Aluno não disponível.',true);
 const t=original.terms||{};
 const isMinor1=Boolean(s.is_minor||s.guardian_name||s.guardian_cpf);
 const isOrigDuo=original.kind==='dupla'||Boolean(original.student2_id);
 const origPartner=original.student2_id?lookup('students',original.student2_id):null;
 const origSigner=String(original.signer_student_index||t.signer_student_index||1);
 const sched=s.current_schedule?.length?s.current_schedule:normalSchedule(t.lesson_schedule,t.weekly_days,t.lesson_time);
 const origSlots=Array.isArray(t.calendar_slot_ids)&&t.calendar_slot_ids.length?t.calendar_slot_ids:(Array.isArray(t.calendar_v6?.slot_ids)&&t.calendar_v6.slot_ids.length?t.calendar_v6.slot_ids:(s.calendar_slot_ids||[]));
 const schedCancelDate=scheduledCancellationDate(original);
 const prevEffectiveEnd=schedCancelDate||t.end_date;
 const start=computeNextRenewalStartDate(prevEffectiveEnd,sched,origSlots);
 const nextFirstDue=computeNextRenewalDueDate(t.first_due_date,start);
 const nextSecondDue=plusMonth(nextFirstDue);
 const currentMode=t.enrollment_mode||(t.package_id?'package':(t.lessons_count?'custom':'package'));
 const curTeacher=t.teacher_id||s.calendar_teacher_id||'';
 const initialKind=isOrigDuo?'dupla':(isMinor1?'menor':'individual');
 const otherStudents=db.students.filter(x=>x.id!==s.id);
 const excludeIds=[s.id,original.student2_id].filter(Boolean);
 const schedBanner=schedCancelDate?`<div class="notice" style="margin-bottom:12px"><strong>Cancelamento agendado:</strong> O último dia de aula da matrícula atual é <b>${dateBR(schedCancelDate)}</b>. O início sugerido para o novo ciclo foi calculado a partir dessa data (${dateBR(start)}).</div>`:'';
 showModal(`<h2>Rematrícula · ${safe(s.full_name)}${origPartner?` & ${safe(origPartner.full_name)}`:''}</h2><p class="modal-intro">Configure o novo ciclo da matrícula (individual ou dupla, pacote, personalizado ou recorrência). O PDF será preparado para assinatura física ou ativado como contrato preexistente.</p>${schedBanner}<form id="renewForm" data-original="${id}" data-student="${s.id}" data-s1-minor="${isMinor1?'true':'false'}" data-kind="${initialKind}"><div class="form-grid">
 <label class="field"><span>Modalidade da aula</span><select name="enrollment_modality" id="manualModality"><option value="individual" ${!isOrigDuo?'selected':''}>Individual (1 aluno)</option><option value="dupla" ${isOrigDuo?'selected':''}>Dupla (2 alunos no mesmo horário)</option></select></label>
 <label class="field"><span>Formato do plano</span><select name="enrollment_mode" id="manualEnrollmentMode"><option value="package" ${currentMode==='package'?'selected':''}>Pacote cadastrado</option><option value="custom" ${currentMode==='custom'?'selected':''}>Pacote personalizado (saldo de aulas)</option><option value="recurrence" ${currentMode==='recurrence'?'selected':''}>Recorrência até o fim do contrato</option></select></label>
 <div id="duoPartnerContainer" class="wide form-grid" style="${isOrigDuo?'':'display:none;'}background:var(--bg-muted,rgba(255,255,255,0.03));border:1px solid var(--border-color,rgba(255,255,255,0.12));border-radius:10px;padding:14px;margin:4px 0">
  <div class="wide"><strong style="font-size:0.95rem">2º Integrante da Dupla</strong></div>
  <label class="field wide"><span>Origem do 2º aluno</span><select name="student2_source" id="student2Source"><option value="existing" ${otherStudents.length?'selected':''}>Selecionar aluno já cadastrado</option><option value="new" ${!otherStudents.length?'selected':''}>Cadastrar novo aluno agora</option></select></label>
  <label class="field wide" id="student2ExistingField" style="${otherStudents.length?'':'display:none'}"><span>2º Aluno</span><select name="student2_id" id="student2Select"><option value="">Selecione o 2º aluno</option>${otherStudents.map(x=>`<option value="${x.id}" ${x.id===original.student2_id?'selected':''} data-minor="${(x.is_minor||x.guardian_name||x.guardian_cpf)?'true':'false'}" data-guardian="${safe(x.guardian_name||'')}">${safe(x.full_name)}${(x.is_minor||x.guardian_name)?' (Menor)':''}</option>`).join('')}</select></label>
  <div id="student2NewFields" class="wide form-grid" style="${otherStudents.length?'display:none':''}">
   ${input('Nome completo do 2º aluno','s2_full_name','','text',false)}
   ${input('Data de nascimento','s2_birth_date','','date',false)}
   ${input('Telefone / WhatsApp','s2_phone','','tel',false)}
   ${input('E-mail','s2_email','','email',false)}
   ${input('CPF','s2_cpf','','text',false)}
   ${input('RG','s2_rg','','text',false)}
   ${input('Profissão','s2_profession','','text',false)}
   <label class="field"><span>Estado civil</span><select name="s2_marital_status"><option value="">Selecione</option>${['Solteiro(a)','Casado(a)','União estável','Divorciado(a)','Viúvo(a)'].map(x=>`<option>${x}</option>`).join('')}</select></label>
   ${input('CEP','s2_cep','','text',false)}
   <div class="wide">${input('Endereço completo','s2_address','','text',false)}</div>
   <div id="s2NewGuardianFields" class="wide form-grid" style="display:none;border-top:1px dashed rgba(255,255,255,0.15);padding-top:10px;margin-top:6px">
    <div class="wide"><span class="small muted">Dados do responsável legal (2º aluno menor de idade)</span></div>
    ${existingGuardiansOptionsHTML('',s.id)}
    ${input('Nome do responsável','s2_guardian_name','','text',false)}
    ${input('CPF do responsável','s2_guardian_cpf','','text',false)}
    ${input('RG do responsável','s2_guardian_rg','','text',false)}
    ${input('Data de nascimento do responsável','s2_guardian_birth_date','','date',false)}
    ${input('E-mail do responsável','s2_guardian_email','','email',false)}
    ${input('WhatsApp do responsável','s2_guardian_phone','','tel',false)}
    ${input('CEP do responsável','s2_guardian_cep','','text',false)}
    <div class="wide">${input('Endereço do responsável','s2_guardian_address','','text',false)}</div>
   </div>
  </div>
  <label class="field wide" id="duoSignerField"><span>Quem assina o contrato? (Contratante)</span><select name="signer_student_index" id="duoSignerSelect"><option value="1" ${origSigner==='1'?'selected':''}>${safe(s.full_name)} (1º aluno)</option><option value="2" ${origSigner==='2'?'selected':''}>${safe(origPartner?.full_name||'2º aluno')} (2º aluno)</option><option value="both">Ambos os contratantes / mesmo responsável legal</option></select></label>
 </div>
 <label class="field"><span>Professor</span><select name="teacher_id" required><option value="">Selecione</option>${options(db.teachers.filter(x=>x.active!==false||x.id===curTeacher),curTeacher)}</select></label>
 ${input('Curso','course',t.course||'Inglês')}
 <label class="field wide" id="renewPackageField" style="${currentMode==='package'?'':'display:none'}"><span>Pacote</span><select name="package_id" id="renewPackage"><option value="">Selecione um pacote cadastrado</option>${options(db.packages.filter(p=>p.active&&(isOrigDuo?p.kind==='dupla':p.kind!=='dupla')),t.package_id)}</select></label>
 <label class="field wide"><span>Modelo</span><select name="type_option" id="renewContractType" required>${contractOptions(initialKind,t.package_id,isPreexistingContract(original)?'preexisting':(original.contract_type_id?`custom:${original.contract_type_id}`:''))}</select></label>
 ${input('Quantidade de aulas','lessons_count',t.lessons_count,'number')}${input('Aulas por semana','weekly_frequency',t.weekly_frequency||1,'number')}${input('Data de início','start_date',start,'date')}
 ${input('Data final','end_date',prevEffectiveEnd>start?prevEffectiveEnd:'','date')}
 <div class="wide" id="calPickerHost">${calendar.getFormPicker(curTeacher,start,false,origSlots,true,excludeIds)}</div>
 ${financialSectionHTML({total:t.total_amount,showExtenso:true,totalExtenso:t.total_extenso,installments:t.installments,installmentAmount:t.installment_amount,firstInstallmentAmount:t.first_installment_amount||'',firstDueDate:nextFirstDue,secondDueDate:t.has_custom_first_installment?nextSecondDue:'',hasCustomFirst:!!t.has_custom_first_installment,enrollmentMode:currentMode,discountAmount:t.discount_amount||'',discountUntil:t.discount_until||'',discountReason:t.discount_reason||''})}<label class="field"><span>Pagamento</span><select name="payment_method">${['Boleto','PIX','Transferência','Cartão'].map(x=>`<option ${t.payment_method===x?'selected':''}>${x}</option>`).join('')}</select></label>
 </div><div id="contractExtraFields"></div>
 <div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Salvar rematrícula e preparar contrato</button></div></form>`);
 const f=$('#renewForm');
 setupManualDuoHandlers(f,s);
 if(isOrigDuo)updateDuoEnrollmentView(f);
 applyEnrollmentModeUI(f,currentMode);
 updateInstallment(f);renderContractExtra();calendar.autoPreview(f);
}


const profileSections=[
 ['profile-personal','profile','Dados pessoais','Nome e e-mail de acesso'],
 ['profile-security','lock','Senha e segurança','Atualizar sua senha'],
 ['profile-schools','school','Escolas vinculadas','Unidades que você administra']
];
const schoolSections=[
 ['settings-identity','school','Informações da escola','Nome, contato e endereço'],
 ['settings-admin','profile','Administradores e permissões','Administrador responsável, convites de administradores e função de professor'],
 ['settings-import','students','Importação de Alunos e Matrículas','Importe alunos, complete cadastros e matricule em lote'],
 ['settings-license','key','Licença e ativação','Validade e código de renovação'],
 // ['settings-backup','school','Backup no Google Drive','Conectar o Drive desta escola'], // recurso preservado para uso futuro
 ['settings-deletion','trash','Exclusão da escola','Agendamento e restauração']
];
function isSuperAdmin(s=currentSchool()){return !!(ui.isPlatformAdmin||(s?.admin_user_id&&ui.user?.id&&s.admin_user_id===ui.user.id));}
function resolveSchoolAdminsList(s=currentSchool()){
 if(ui.schoolAdmins?.school_id===s?.id&&Array.isArray(ui.schoolAdmins?.admins)&&ui.schoolAdmins.admins.length)return ui.schoolAdmins.admins;
 const members=(ui.schoolMembers||[]).filter(m=>m.role==='admin');
 const ids=[...new Set([s?.admin_user_id,...members.map(m=>m.user_id)].filter(Boolean))];
 return ids.map(uid=>{
  const prof=(db.profiles||[]).find(p=>p.id===uid)||(uid===ui.user?.id?{id:uid,email:ui.user.email}:null);
  const email=String(prof?.email||(uid===ui.user?.id?ui.user?.email:'')||'').trim().toLowerCase();
  const fullName=(uid===ui.user?.id&&ui.user?.user_metadata?.full_name)||email.split('@')[0]||'Administrador';
  const teacher=(db.teachers||[]).find(t=>email&&t.email?.trim().toLowerCase()===email);
  return {user_id:uid,full_name:fullName,email:email||'—',is_super:uid===s?.admin_user_id,teacher_id:teacher?.id||null,is_teacher:!!(teacher&&teacher.active!==false)};
 });
}
function settingsAdminsPanel(s,pending){
 const superUser=isSuperAdmin(s),admins=resolveSchoolAdminsList(s);
 const invites=(ui.schoolAdmins?.school_id===s?.id&&Array.isArray(ui.schoolAdmins?.invites))?ui.schoolAdmins.invites:[];
 const superAdminRow=admins.find(a=>a.is_super)||{email:ui.user?.email||'—',full_name:ui.user?.user_metadata?.full_name||'Administrador Super'};
 const adminRows=admins.map(a=>{
  const canToggleTeacher=!pending&&(superUser||a.user_id===ui.user?.id);
  const canRemove=!pending&&superUser&&!a.is_super;
  return row([
   `<b>${safe(a.full_name||'Administrador')}</b><div class="muted">${safe(a.email||'—')}</div>`,
   a.is_super?'<span class="pill pill-signed">Administrador Super</span>':'<span class="pill">Administrador</span>',
   a.is_teacher?'<span class="pill pill-signed">Também é professor</span>':'<span class="pill">Apenas administração</span>',
   `<div class="actions">${canToggleTeacher?`<button type="button" class="table-action-btn ${a.is_teacher?'':'primary'}" data-action="adminToggleTeacher" data-id="${safe(a.user_id)}" data-enable="${a.is_teacher?'false':'true'}" data-name="${safe(a.full_name||'')}">${ico('teachers',13)} <span>${a.is_teacher?'Desativar como professor':'Tornar professor'}</span></button>`:''}${canRemove?`<button type="button" class="table-action-btn danger" data-action="removeSchoolAdmin" data-id="${safe(a.user_id)}" data-email="${safe(a.email||'')}">${ico('trash',13)} <span>Remover admin</span></button>`:''}</div>`
  ]);
 });
 const inviteRows=invites.map(inv=>{
  const link=typeof location!=='undefined'?location.origin+location.pathname+'#admin/'+(inv.invite_token||''):'';
  const waText=encodeURIComponent(`Olá, ${inv.full_name}! Segue seu link exclusivo de acesso administrativo ao Campanella:\n${link}`);
  const mailSub=encodeURIComponent(`Convite de administrador · ${currentSchool().name||'Campanella'}`);
  const mailBody=encodeURIComponent(`Olá, ${inv.full_name}!\n\nSegue seu link exclusivo para ativar o acesso administrativo na escola:\n${link}`);
  return row([
   `<b>${safe(inv.full_name)}</b><div class="muted">${safe(inv.email)}</div>`,
   inv.also_teacher?'<span class="pill pill-sent">Admin + Professor</span>':'<span class="pill">Administrador</span>',
   inv.expires_at?dateBR(String(inv.expires_at).slice(0,10)):'14 dias',
   `<div class="actions">${inv.invite_token?`<button type="button" class="table-action-btn" data-action="copyAdminInviteLink" data-token="${safe(inv.invite_token)}">${ico('key',13)} <span>Copiar link</span></button><a class="table-action-btn" href="https://wa.me/?text=${waText}" target="_blank" rel="noopener">${ico('arrow',13)} <span>WhatsApp</span></a><a class="table-action-btn" href="mailto:${encodeURIComponent(inv.email)}?subject=${mailSub}&body=${mailBody}">${ico('profile',13)} <span>E-mail</span></a>`:''}${superUser?`<button type="button" class="table-action-btn danger" data-action="revokeAdminInvite" data-id="${safe(inv.id)}">${ico('trash',13)} <span>Revogar</span></button>`:''}</div>`
  ]);
 });
 const inviteSection=superUser
  ?`<h3 class="form-section" style="margin-top:20px">Convidar novo administrador</h3><p class="muted">Gere um link exclusivo e seguro para enviar ao convidado por WhatsApp ou e-mail. Ao abrir o link, ele definirá sua senha e ativará o acesso administrativo (e opcionalmente docente) nesta escola.</p><form id="inviteAdminForm" class="license-form"><div class="form-grid">${input('Nome completo','full_name','','text')}${input('E-mail do novo administrador','email','','email')}<label class="field wide checkrow"><input type="checkbox" name="also_teacher" value="1"> Também cadastrar e habilitar como professor desta escola</label></div><div class="form-footer"><button class="btn" type="submit" ${pending?'disabled':''}>${ico('plus',15)} Gerar link de convite</button></div></form>${invites.length?`<h3 class="form-section" style="margin-top:20px">Convites pendentes</h3><p class="muted" style="margin-bottom:10px">Estes são os links de convite gerados. Você pode copiar ou reenviar por WhatsApp/e-mail a qualquer momento:</p>${table(['Convidado','Perfil','Expira em','Ações'],inviteRows)}`:''}`
  :`<p class="form-note" style="margin-top:16px">Somente o <b>Administrador Super</b> (${safe(superAdminRow.email)}) pode convidar ou remover outros administradores.</p>`;
 const teamPanel=preferencesPanel(
  'Administradores da escola',
  'Gerencie os administradores desta unidade e habilite administradores (incluindo o Administrador Super) para também atuarem como professores.',
  `${table(['Administrador','Cargo','Atuação docente','Ações'],adminRows,'Nenhum administrador encontrado.')}${inviteSection}`,
  'profile'
 );
 const transferPanel=preferencesPanel(
  'Administrador responsável',
  'Transfira a titularidade de Administrador Super para outra conta existente.',
  `<p><b>${safe(superAdminRow.email)}</b> <span class="pill pill-signed" style="margin-left:6px">Administrador Super</span></p><p class="muted">A licença e os registros continuam pertencendo à escola. O novo titular passa a ser o Administrador Super.</p><form id="transferAdminForm" class="license-form"><label class="field"><span>E-mail do novo Administrador Super</span><input name="email" type="email" placeholder="admin@escola.com.br" required ${pending||!superUser?'disabled':''}></label><div class="form-footer"><button class="btn light" ${pending||!superUser?'disabled':''}>Transferir administração</button></div></form>`,
  'lock'
 );
 return `${teamPanel}${transferPanel}`;
}
function preferencesOverview(sections,description){return `<div class="preferences-overview-grid">${sections.map(([page,icon,label,hint])=>`<button class="preferences-tile" type="button" data-action="navigate" data-page="${page}"><span class="preferences-tile-icon">${ico(icon,18)}</span><span class="preferences-tile-copy"><b>${safe(label)}</b><small>${safe(hint)}</small></span>${ico('arrow',15)}</button>`).join('')}</div>`;}
function preferencesLayout(scope,headingText,description,sections,selection,main){return `${heading(scope,headingText,description)}<div class="preferences-layout"><nav class="preferences-nav" aria-label="${safe(headingText)}"><div class="preferences-nav-title">Configurações</div><button class="preferences-nav-item ${selection===sections[0][0].split('-')[0]?'selected':''}" type="button" data-action="navigate" data-page="${sections[0][0].split('-')[0]}">${ico('dashboard',16)}<span>Visão geral</span></button>${sections.map(([page,icon,label])=>`<button class="preferences-nav-item ${selection===page?'selected':''}" type="button" data-action="navigate" data-page="${page}">${ico(icon,16)}<span>${safe(label)}</span>${ico('arrow',13)}</button>`).join('')}</nav><div class="preferences-main">${main}</div></div>`;}
function preferencesPanel(title,description,body,icon='settings',extra=''){return `<section class="panel preferences-panel"><div class="preferences-panel-heading"><span class="preferences-panel-symbol">${ico(icon,18)}</span><div><h2>${safe(title)}</h2><p>${safe(description)}</p></div></div><div class="preferences-panel-body">${body}</div>${extra}</section>`;}
function profileView(){const user=ui.user||{},name=user.user_metadata?.full_name||'',section=ui.page;
 let main='';
 if(section==='profile-personal')main=preferencesPanel('Dados pessoais','Mantenha as informações de sua conta atualizadas.',`<form id="profileForm" class="license-form">${input('Nome completo','full_name',name)}<label class="field"><span>E-mail de acesso</span><input type="email" value="${safe(user.email||'')}" disabled></label><p class="form-note">Seu nome será mostrado no menu da conta. O e-mail é utilizado para entrar no sistema.</p><div class="form-footer"><button class="btn">Salvar alterações</button></div></form>`,'profile');
 else if(section==='profile-security')main=preferencesPanel('Senha e segurança','Altere sua senha de acesso ao Campanella.',`<form id="profilePasswordForm" class="license-form"><label class="field"><span>Nova senha</span><input type="password" name="password" autocomplete="new-password" minlength="8" required></label><label class="field"><span>Confirmar nova senha</span><input type="password" name="password_confirm" autocomplete="new-password" minlength="8" required></label><p class="form-note">Utilize pelo menos 8 caracteres. O Supabase poderá solicitar nova autenticação.</p><div class="form-footer"><button class="btn" type="submit">Atualizar senha</button></div></form>`,'lock');
 else if(section==='profile-schools')main=preferencesPanel(`Escolas vinculadas (${ui.schools.length})`,'Cada escola possui seus próprios dados e uma licença independente.',`<div class="profile-school-list">${ui.schools.map(s=>`<button type="button" class="profile-school-item" data-action="selectSchool" data-id="${safe(s.id)}">${ico('school',16)}<span>${safe(s.name)}</span>${fullSchoolStatus(s)}</button>`).join('')||'<p class="muted">Nenhuma escola vinculada à sua conta.</p>'}</div><div class="form-footer"><button type="button" class="btn light" data-action="showActivation">${ico('plus',15)} Ativar outra escola</button></div>`,'school');
 else main=preferencesOverview(profileSections,'Selecione uma categoria ao lado para alterar seus dados, senha ou visualizar as escolas que administra.');
 return preferencesLayout('Conta pessoal','Configurações do perfil','Gerencie sua conta pessoal separadamente das escolas.',profileSections,section,main);
}
function schoolRemovalNotice(s){if(!s.deletion_requested_at)return '';const canRestore=s.deletion_due_at&&new Date(s.deletion_due_at)>new Date()&&!s.deletion_started_at;const restoreControl=!canRestore?`<strong>Prazo encerrado · limpeza em andamento</strong>`:(isSuperAdmin(s)?`<button class="btn light" data-action="restoreSchool" data-id="${safe(s.id)}">${ico('restore',15)} Restaurar escola</button>`:`<span class="small muted">Somente o Administrador Super (dono) da escola pode restaurar a escola.</span>`);return `<section class="deletion-banner"><div>${ico('trash',20)}<div><b>Exclusão agendada</b><p>Esta escola está desativada. A exclusão pode ser cancelada pelo Administrador Super até ${new Date(s.deletion_due_at).toLocaleString('pt-BR')}. Depois disso, os dados serão removidos pela rotina do servidor.</p></div></div>${restoreControl}</section>`;}
function settingsView(){const s=currentSchool(),l=ui.schoolLicense,section=ui.page;const pending=!!s.deletion_requested_at;
 let main='';
 if(section==='settings-import')main=onboarding.view();
 else if(section==='settings-identity')main=preferencesPanel('Informações da escola','Atualize os dados institucionais da unidade.',`<form id="schoolDetailsForm" class="license-form">${input('Nome da escola','name',s.name)}${input('CNPJ da escola','cnpj',s.cnpj||'','text',false)}${input('E-mail institucional','contact_email',s.contact_email||'','email',false)}${input('Telefone / WhatsApp','contact_phone',s.contact_phone||'','text',false)}<label class="field"><span>Endereço da escola</span><textarea name="address" maxlength="500" rows="3">${safe(s.address||'')}</textarea></label><div class="form-footer"><button class="btn" ${pending?'disabled':''}>Salvar informações</button></div></form>`,'school');
 else if(section==='settings-license'){
  const limits=schoolPlanLimits(l);
  const activeStudents=currentSchoolActiveStudentsCount();
  const activeTeachers=currentSchoolActiveTeachersCount();
  const studentsPct=limits.maxStudents>0&&limits.maxStudents<999999?Math.min(100,Math.round((activeStudents/limits.maxStudents)*100)):0;
  const teachersPct=limits.maxTeachers>0&&limits.maxTeachers<999999?Math.min(100,Math.round((activeTeachers/limits.maxTeachers)*100)):0;
  const planBody=`<div class="school-plan-card">
   <div class="school-plan-header">
    <div>
     <div class="eyebrow">Plano contratado</div>
     <h3><span class="pill ${limits.badgeClass}">${limits.planName}</span></h3>
    </div>
    <div class="school-plan-price">
     <strong>R$ ${limits.monthlyPrice},00</strong><span>/mês</span>
    </div>
   </div>
   <div class="school-license-summary">
    <div><span>Situação</span>${fullSchoolStatus(s)}</div>
    <div><span>Modalidade</span><b>${safe(l?.kind==='cortesia'?'Cortesia / teste':l?'Paga':'Não definida')}</b></div>
    <div><span>Vencimento</span><b>${safe(licenseExpiration(l))}</b></div>
   </div>
   ${limits.crmOnly?`
   <div class="crm-plan-notice">
    <p><strong>Plano Somente CRM:</strong> Sua escola tem acesso liberado aos módulos de CRM, leads, pipeline e agendamentos.</p>
    <p class="small muted">Para utilizar matrículas, contratos digitais e agenda docente, solicite upgrade para um dos nossos planos de gestão escolar (Essencial, Profissional ou Avançado).</p>
    <button class="btn light mini" type="button" data-action="contactUpgradeSupport" style="margin-top:10px">${ico('school',14)} Ver opções de upgrade</button>
   </div>`:`
   <div class="plan-usage-section">
    <div class="plan-usage-item">
     <div class="plan-usage-labels">
      <span><b>Alunos ativos:</b> ${activeStudents} de ${limits.maxStudents>=999999?'Ilimitado':limits.maxStudents}${limits.extraStudentsPacks>0?` (${limits.baseStudents} base + ${limits.extraStudents} adicionais)`:''}</span>
      <span><b>${limits.maxStudents>=999999?'Livre':studentsPct+'%'}</b></span>
     </div>
     <div class="plan-progress-track">
      <div class="plan-progress-fill ${studentsPct>=90?'danger':studentsPct>=75?'warning':''}" style="width:${limits.maxStudents>=999999?100:studentsPct}%"></div>
     </div>
    </div>
    <div class="plan-usage-item" style="margin-top:14px">
     <div class="plan-usage-labels">
      <span><b>Professores ativos:</b> ${activeTeachers} de ${limits.maxTeachers>=999999?'Ilimitado':limits.maxTeachers}${limits.extraTeachers>0?` (${limits.baseTeachers} base + ${limits.extraTeachers} adicionais)`:''}</span>
      <span><b>${limits.maxTeachers>=999999?'Livre':teachersPct+'%'}</b></span>
     </div>
     <div class="plan-progress-track">
      <div class="plan-progress-fill ${teachersPct>=90?'danger':teachersPct>=75?'warning':''}" style="width:${limits.maxTeachers>=999999?100:teachersPct}%"></div>
     </div>
    </div>
   </div>
   <div class="plan-upgrade-hint">
    <h4>Precisa de mais capacidade?</h4>
    <p>Você pode expandir os limites da sua escola a qualquer momento:</p>
    <div class="plan-addons-chips">
     <span><b>+10 alunos ativos:</b> R$ 15/mês</span>
     <span><b>+1 professor ativo:</b> R$ 10/mês</span>
    </div>
    <div style="margin-top:10px"><button class="btn light mini" type="button" data-action="contactUpgradeSupport">${ico('school',14)} Falar com suporte para upgrade</button></div>
   </div>`}
  </div>
  <form id="renewSchoolKeyForm" class="license-form"><label class="field"><span>Aplicar nova chave de licença</span><input type="text" name="key" placeholder="CAMP-XXXXXXXX-..." autocomplete="off" spellcheck="false" required></label><div class="form-footer"><button class="btn light" ${pending?'disabled':''}>${ico('key',15)} Aplicar código</button></div></form>
  ${platformPlansShowcase(limits.plan)}`;
  main=preferencesPanel('Licença, Plano e Capacidade','Consulte o plano atual, o consumo de alunos e professores ou aplique uma nova chave.',planBody,'key');
 }
 else if(section==='settings-admin')main=settingsAdminsPanel(s,pending);
 else if(section==='settings-backup')main=preferencesPanel('Backup no Google Drive','Cada escola autoriza seu próprio Drive. Os PDFs finais e certificados são copiados após a assinatura.',`<div class="school-license-summary"><div><span>Conexão</span><b>${ui.driveConnection?.connected?'Drive conectado':'Não conectado'}</b></div><div><span>Último backup</span><b>${ui.driveConnection?.last_success_at?new Date(ui.driveConnection.last_success_at).toLocaleString('pt-BR'):'Ainda não realizado'}</b></div></div>${ui.driveConnection?.last_error?`<p class="notice">${safe(ui.driveConnection.last_error)}</p>`:''}<p class="form-note">O backup fica sob controle da conta Google autorizada por esta escola. Não inclua contas compartilhadas sem autorização. O Drive poderá ser desconectado aqui.</p><div class="form-footer">${ui.driveConnection?.connected?`<button class="btn light" data-action="driveConnect" ${pending?'disabled':''}>Trocar conta Google</button><button class="btn danger" data-action="driveDisconnect">Desconectar Drive</button>`:`<button class="btn" data-action="driveConnect" ${pending?'disabled':''}>Conectar Google Drive</button>`}</div>`,'school');
 else if(section==='settings-deletion')main=preferencesPanel('Exclusão da escola','Gerencie a exclusão programada com prazo de 30 dias.',`<div class="settings-danger-copy"><p>Ao solicitar a exclusão, o acesso operacional é interrompido. O Administrador Super tem <b>30 dias para restaurar</b> a escola. Depois, o sistema poderá apagar permanentemente seus dados e arquivos.</p></div>${pending?(s.deletion_due_at&&new Date(s.deletion_due_at)>new Date()&&!s.deletion_started_at?(isSuperAdmin(s)?`<button class="btn light" data-action="restoreSchool" data-id="${safe(s.id)}">${ico('restore',15)} Cancelar exclusão</button>`:'<p class="muted">Somente o Administrador Super (dono) da escola pode restaurar a escola.</p>'):'<p class="muted">Prazo para restauração encerrado.</p>'):`<button class="btn danger" data-action="deleteSchool" ${!canAdmin()||!isSuperAdmin(s)?'disabled':''}>${ico('trash',15)} Solicitar exclusão</button>`}`,'trash');
 else main=`<div class="settings-hero"><span class="school-hero-icon">${ico('school',20)}</span><div><div class="eyebrow">Escola selecionada</div><h2>${safe(s.name)}</h2><div class="settings-hero-meta">${fullSchoolStatus(s)}<span>Validade: ${safe(licenseExpiration(l))}</span></div></div></div>${preferencesOverview(schoolSections,'Selecione uma categoria para gerenciar a instituição, a licença, os administradores ou a exclusão da escola.')}`;
 const notice=pending?schoolRemovalNotice(s):'';
 return `${notice}${preferencesLayout('Escola','Configurações da escola',`Administração de ${safe(s.name||'sua unidade')} organizada por categorias.`,schoolSections,section,main)}`;
}
function schoolsView(){return `${heading('Conta e unidades','Minhas escolas','Alterne entre suas unidades ou ative uma nova escola com uma chave exclusiva.',`<button class="btn" data-action="showActivation">${ico('plus',15)} Ativar escola</button>`)}<div class="school-cards enhanced-school-cards">${ui.schools.map(s=>{const l=schoolLicense(s.id);return `<section class="school-card ${s.id===ui.schoolId?'is-current':''}"><span class="school-card-icon">${ico('school',20)}</span><div><h3>${safe(s.name)}</h3><p>${fullSchoolStatus(s)} · ${safe(licenseExpiration(l))}</p><small>${safe(s.contact_email||'Sem e-mail institucional')}</small></div><div class="school-card-actions"><button class="table-action-btn ${s.id===ui.schoolId?'primary':''}" data-action="selectSchool" data-id="${safe(s.id)}">${ico('school',13)} <span>${s.id===ui.schoolId?'Abrir escola':'Acessar'}</span></button></div></section>`;}).join('')||'<p class="muted">Nenhuma escola cadastrada.</p>'}</div>`;}
function activationModal(){showModal(`<div class="eyebrow">Nova unidade</div><h2>Ativar outra escola</h2><p class="modal-intro">Cada nova escola precisa de uma chave própria, emitida pelo proprietário do Campanella. O administrador da escola será você.</p>${activationForm()}`);}
function renameSchoolForm(){showModal(`<h2>Renomear escola</h2><p class="modal-intro">Altera apenas o nome, mantendo a licença e todos os registros.</p><form id="renameSchoolForm">${input('Nome da escola','name',currentSchool().name)}<div class="form-footer"><button class="btn">Salvar nome</button></div></form>`);}
function licensePeriodOptions(){return `<label class="field"><span>Validade</span><select name="validity_mode" id="licenseValidity"><option value="days">Dias após a ativação</option><option value="date">Data de vencimento exata</option><option value="unlimited">Sem vencimento</option></select></label><div id="licensePeriodFields"><label class="field"><span>Quantidade de dias</span><input name="validity_days" type="number" min="1" max="3650" value="30" required></label></div>`;}
function updateLicensePeriodFields(e){
 const mode=e?.target?.value||$('#licenseValidity')?.value||'days';
 const box=$('#licensePeriodFields');
 if(!box)return;
 if(mode==='days')box.innerHTML='<label class="field"><span>Quantidade de dias</span><input name="validity_days" type="number" min="1" max="3650" value="30" required></label>';
 else if(mode==='date')box.innerHTML=`<label class="field"><span>Data de vencimento exata</span><input name="expires_on" type="date" min="${today()}" required></label>`;
 else box.innerHTML='<p class="form-note">Licença por tempo indeterminado.</p>';
}
function licenseCreateForm(presetPlan='essencial'){
 showModal(`<div class="eyebrow">Administração Campanella</div><h2>Gerar chave de ativação</h2><p class="modal-intro">A chave será vinculada ao destinatário e valerá para a criação de uma única escola com o plano e limites escolhidos.</p>
 <form id="issueLicenseForm" class="license-form">
  ${input('Nome do destinatário','recipient_name')}
  ${input('E-mail autorizado','recipient_email','','email')}
  ${input('Nome da escola','school_name')}
  <label class="field"><span>Modalidade</span>
   <select name="kind">
    <option value="paga">Licença paga (Pix manual)</option>
    <option value="cortesia">Cortesia / testador</option>
   </select>
  </label>
  ${licensePlanOptions(presetPlan,false)}
  ${licenseAddonsFields(0,0)}
  ${licensePeriodOptions()}
  <div class="notice">A chave será exibida uma única vez. O plano e os adicionais definidos entrarão em vigor automaticamente na ativação.</div>
  <div class="form-footer"><button class="btn">Gerar chave</button></div>
 </form>`);
 const f=$('#issueLicenseForm');
 if(f){
  updateLicenseCalcPreview(f);
  f.addEventListener('input',()=>updateLicenseCalcPreview(f));
  f.addEventListener('change',()=>updateLicenseCalcPreview(f));
  $('#licenseValidity')?.addEventListener('change',updateLicensePeriodFields);
 }
}
function licenseManageForm(id){
 const school=ui.platformSchools.find(s=>s.id===id),license=schoolLicense(id);if(!school)return;
 const limits=schoolPlanLimits(license);
 showModal(`<div class="eyebrow">Gerenciar licença</div><h2>${safe(school.name)}</h2>
 <p class="modal-intro">${licenseSummary(license)} · Vencimento: ${safe(licenseExpiration(license))}</p>
 <form id="manageLicenseForm" data-school="${safe(id)}">
  <label class="field"><span>Ação</span>
   <select name="action" id="licenseManageAction">
    <option value="set_plan_and_addons">Alterar plano e adicionais</option>
    <option value="extend">Adicionar dias ao vencimento</option>
    <option value="set_date">Definir uma data de vencimento</option>
    <option value="unlimited">Liberar cortesia sem vencimento</option>
    <option value="mark_paid">Marcar como paga</option>
    <option value="mark_courtesy">Marcar como cortesia</option>
    <option value="suspend">Suspender acesso</option>
    <option value="resume">Reativar acesso</option>
   </select>
  </label>
  <div id="licenseManageFields"></div>
  <div class="form-section-title" style="margin-top:16px"><b>Plano e capacidade da escola</b></div>
  ${licensePlanOptions(limits.plan,true)}
  ${licenseAddonsFields(limits.extraStudentsPacks,limits.extraTeachers)}
  <label class="field" style="margin-top:14px"><span>Observação opcional</span><textarea name="note" rows="2" placeholder="Ex.: Pix recebido em 03/11">${safe(license?.note||'')}</textarea></label>
  <div class="form-footer"><button class="btn">Confirmar alteração</button></div>
 </form>`);
 const f=$('#manageLicenseForm');
 const act=$('#licenseManageAction');
 function syncActionFields(){
  const v=act?.value;
  const flds=$('#licenseManageFields');
  if(!flds)return;
  if(v==='extend')flds.innerHTML=`<label class="field"><span>Adicionar dias</span><input name="days" type="number" min="1" max="3650" value="30" required></label>`;
  else if(v==='set_date')flds.innerHTML=`<label class="field"><span>Nova data de vencimento</span><input name="expires_on" type="date" min="${today()}" value="${license?.expires_on||today()}" required></label>`;
  else flds.innerHTML='';
 }
 if(act)act.addEventListener('change',syncActionFields);
 syncActionFields();
 if(f){
  updateLicenseCalcPreview(f);
  f.addEventListener('input',()=>updateLicenseCalcPreview(f));
  f.addEventListener('change',()=>updateLicenseCalcPreview(f));
 }
}
function platformTransferForm(id){const school=ui.platformSchools.find(s=>s.id===id);if(!school)return;showModal(`<h2>Trocar administrador</h2><p class="modal-intro">${safe(school.name)}. Essa alteração mantém a licença e todos os cadastros, mas revoga o acesso do administrador anterior.</p><form id="platformTransferForm" data-school="${safe(id)}">${input('E-mail do novo administrador','email','','email')}<div class="form-footer"><button class="btn">Transferir administração</button></div></form>`);}
function schoolRenewalForm(id){
 const s=ui.platformSchools.find(x=>x.id===id);if(!s)return;
 const l=schoolLicense(id);
 const limits=schoolPlanLimits(l);
 const email=ui.platformProfiles.find(p=>p.id===s.admin_user_id)?.email||'Administrador';
 showModal(`<div class="eyebrow">Nova licença para escola existente</div><h2>${safe(s.name)}</h2><p class="modal-intro">O código será válido SOMENTE para esta escola, para o administrador <b>${safe(email)}</b>. Você pode renovar mantendo o plano ou aplicando upgrade.</p>
 <form id="issueRenewalForm" class="license-form" data-school="${safe(id)}">
  <label class="field"><span>Tipo da licença</span>
   <select name="kind">
    <option value="paga">Paga (Pix recebido)</option>
    <option value="cortesia">Cortesia / teste</option>
   </select>
  </label>
  ${licensePlanOptions(limits.plan,true)}
  ${licenseAddonsFields(limits.extraStudentsPacks,limits.extraTeachers)}
  ${licensePeriodOptions()}
  <p class="form-note">O novo plano e adicionais passam a valer no momento em que o administrador aplicar o código.</p>
  <div class="form-footer"><button class="btn">Gerar nova chave</button></div>
 </form>`);
 const f=$('#issueRenewalForm');
 if(f){
  updateLicenseCalcPreview(f);
  f.addEventListener('input',()=>updateLicenseCalcPreview(f));
  f.addEventListener('change',()=>updateLicenseCalcPreview(f));
  $('#licenseValidity')?.addEventListener('change',updateLicensePeriodFields);
 }
}
function platformSchoolDetail(id){
 const s=ui.platformSchools.find(x=>x.id===id);if(!s)return;
 const l=schoolLicense(id);
 const limits=schoolPlanLimits(l);
 const email=ui.platformProfiles.find(p=>p.id===s.admin_user_id)?.email||'Sem administrador';
 const events=ui.platformEvents.filter(e=>e.school_id===id).slice(0,15);
 showModal(`<div class="eyebrow">Administração da plataforma</div><h2>${safe(s.name)}</h2>
 <p class="modal-intro">${fullSchoolStatus(s)} · ${safe(email)}</p>
 <div class="detail-grid">
  <div class="detail-item"><span>Modalidade</span><strong>${safe(l?.kind==='cortesia'?'Cortesia':'Paga')}</strong></div>
  <div class="detail-item"><span>Plano</span><strong><span class="pill ${limits.badgeClass}">${limits.planName}</span></strong></div>
  <div class="detail-item"><span>Mensalidade</span><strong>R$ ${limits.monthlyPrice},00 / mês</strong></div>
  <div class="detail-item"><span>Vencimento</span><strong>${safe(licenseExpiration(l))}</strong></div>
  <div class="detail-item"><span>Capacidade de alunos</span><strong>${limits.crmOnly?'Somente CRM':`${limits.maxStudents} alunos ativos`}</strong></div>
  <div class="detail-item"><span>Equipe docente</span><strong>${limits.crmOnly?'Somente CRM':`${limits.maxTeachers} professores`}</strong></div>
 </div>
 <p class="form-note" style="margin-top:14px">Contato: ${safe(s.contact_email||'Não informado')} · ${safe(s.contact_phone||'Sem telefone')}<br>Endereço: ${safe(s.address||'Não informado')}</p>
 ${s.deletion_requested_at?`<p class="notice">Exclusão agendada para ${new Date(s.deletion_due_at).toLocaleString('pt-BR')}.</p>${isSuperAdmin(s)?`<button class="btn light" data-action="restoreSchool" data-id="${safe(s.id)}">Restaurar escola</button>`:''}`:''}
 <div class="form-footer">
  <button class="btn light" data-action="platformTransfer" data-id="${safe(id)}">Trocar administrador</button>
  <button class="btn light" data-action="manageLicense" data-id="${safe(id)}">Gerenciar licença & plano</button>
  <button class="btn" data-action="issueRenewal" data-id="${safe(id)}" ${s.deletion_requested_at?'disabled':''}>Nova chave</button>
 </div>
 <h3 class="form-section">Histórico recente</h3>
 ${events.length?`<div class="school-event-list">${events.map(ev=>`<div><span>${new Date(ev.created_at).toLocaleString('pt-BR')}</span><b>${safe(ev.action.replaceAll('_',' '))}</b><small>${safe(ev.detail?.observacao||ev.detail?.plano?`Plano: ${ev.detail.plano}`:'')}</small></div>`).join('')}</div>`:'<p class="muted">Nenhuma movimentação registrada.</p>'}`);
}
function licensesView(){
 const schools=ui.platformSchools,keys=ui.platformKeys,renewals=ui.platformRenewalKeys;
 const active=schools.filter(s=>!s.deletion_requested_at&&schoolLicense(s.id)&&!schoolLicense(s.id).suspended_at&&(!schoolLicense(s.id).expires_on||schoolLicense(s.id).expires_on>=today())).length;
 const expired=schools.filter(s=>!s.deletion_requested_at&&schoolLicense(s.id)?.expires_on&&schoolLicense(s.id).expires_on<today()&&!schoolLicense(s.id).suspended_at).length;
 const suspended=schools.filter(s=>s.deletion_requested_at||schoolLicense(s.id)?.suspended_at).length;
 const crmCount=schools.filter(s=>schoolPlanLimits(schoolLicense(s.id)).crmOnly).length;
 const isMatch=s=>[s.name,ui.platformProfiles.find(p=>p.id===s.admin_user_id)?.email,s.contact_email].join(' ').toLowerCase().includes(ui.platformSearch.toLowerCase());
 const status=s=>s.deletion_requested_at?'deleting':schoolLicense(s.id)?.suspended_at?'suspended':!schoolLicense(s.id)?'missing':schoolLicense(s.id).expires_on&&schoolLicense(s.id).expires_on<today()?'expired':'active';
 const filtered=schools.filter(s=>{
  if(!isMatch(s))return false;
  if(ui.platformFilter==='all')return true;
  if(ui.platformFilter==='courtesy')return schoolLicense(s.id)?.kind==='cortesia';
  if(ui.platformFilter.startsWith('plan_')){
   return schoolPlanLimits(schoolLicense(s.id)).plan===ui.platformFilter.replace('plan_','');
  }
  return ui.platformFilter===status(s);
 });
 const code=ui.newlyIssuedKey?`<section class="license-key-reveal"><div class="eyebrow">Código recém-gerado · copie agora</div><p class="license-code">${safe(ui.newlyIssuedKey)}</p><div class="actions"><button class="btn" data-action="copyIssuedKey">Copiar código</button><button class="btn ghost" data-action="hideIssuedKey">Ocultar</button></div><p class="small muted">Este código não será exibido novamente. Envie ao administrador da escola.</p></section>`:'';

 return `${heading('Administração da plataforma','Gestão de escolas','Visão de todos os clientes do Campanella, planos contratados e limites de capacidade.',`<button class="btn" data-action="issueLicense">${ico('plus',17)} Gerar chave para nova escola</button>`)}
 ${code}
 <div class="metric-grid platform-metrics">
  <div class="metric"><span class="metric-icon">${ico('school',22)}</span><div class="metric-value">${schools.length}</div><div class="metric-label">Escolas cadastradas</div></div>
  <div class="metric"><span class="metric-icon">${ico('check',22)}</span><div class="metric-value">${active}</div><div class="metric-label">Licenças ativas</div></div>
  <div class="metric"><span class="metric-icon">${ico('calendar',22)}</span><div class="metric-value">${expired}</div><div class="metric-label">Licenças vencidas</div></div>
  <div class="metric"><span class="metric-icon">${ico('leads',22)}</span><div class="metric-value">${crmCount}</div><div class="metric-label">Escolas no Plano CRM</div></div>
 </div>
 ${platformPlansShowcase()}
 <section class="panel">
  <div class="panel-head panel-controls">
   <h2>Escolas e clientes <span class="muted small">(${filtered.length})</span></h2>
   <div class="platform-filters">
    <input type="search" class="search" id="platformSearch" placeholder="Buscar escola ou administrador" value="${safe(ui.platformSearch)}" aria-label="Buscar escolas">
    <select id="platformFilter" aria-label="Filtrar escolas">
     ${[['all','Todas as escolas'],['active','Ativas'],['expired','Vencidas'],['plan_crm','Plano CRM (Somente CRM)'],['plan_essencial','Plano Essencial'],['plan_profissional','Plano Profissional'],['plan_avancado','Plano Avançado'],['suspended','Suspensas'],['courtesy','Cortesias'],['deleting','Exclusão agendada'],['missing','Sem licença']].map(([v,n])=>`<option value="${v}" ${ui.platformFilter===v?'selected':''}>${n}</option>`).join('')}
    </select>
   </div>
  </div>
  ${table(['Escola','Administrador','Plano / Capacidade','Situação','Validade','Ações'],filtered.map(s=>{
   const l=schoolLicense(s.id);
   const limits=schoolPlanLimits(l);
   const email=ui.platformProfiles.find(p=>p.id===s.admin_user_id)?.email||'Sem administrador';
   const capDesc=limits.crmOnly?'Somente CRM':`${limits.maxStudents} alunos · ${limits.maxTeachers} profs`;
   const addonsNote=limits.extraStudentsPacks>0||limits.extraTeachers>0?` <small class="muted">(+${limits.extraStudentsPacks*10} al / +${limits.extraTeachers} pf)</small>`:'';
   const planCell=`<div><span class="pill ${limits.badgeClass}">${limits.planName}</span><div class="muted small">${capDesc}${addonsNote} · <b>R$ ${limits.monthlyPrice}/mês</b></div></div>`;
   return row([
    `<strong>${safe(s.name)}</strong><div class="muted">${safe(s.contact_email||'Sem e-mail institucional')}</div>`,
    safe(email),
    planCell,
    `${fullSchoolStatus(s)}<div class="muted">${safe(l?.kind==='cortesia'?'Cortesia':'Paga')}</div>`,
    safe(licenseExpiration(l)),
    `<div class="actions">
      <button class="table-action-btn" data-action="platformSchoolDetail" data-id="${safe(s.id)}">${ico('eye',14)} <span>Detalhes</span></button>
      <button class="table-action-btn" data-action="manageLicense" data-id="${safe(s.id)}">${ico('settings',14)} <span>Plano</span></button>
      <button class="table-action-btn primary" data-action="issueRenewal" data-id="${safe(s.id)}" ${s.deletion_requested_at?'disabled':''}>${ico('key',14)} <span>Nova chave</span></button>
     </div>`
   ]);
  }),'Nenhuma escola encontrada.')}
 </section>
 <section class="panel">
  <div class="panel-head"><h2>Chaves emitidas</h2><span class="muted small">${keys.filter(k=>!k.redeemed_at&&!k.revoked_at).length+renewals.filter(k=>!k.redeemed_at&&!k.revoked_at).length} disponíveis</span></div>
  ${table(['Destinatário','Escola','Plano / Prazo','Situação','Ação'],[...renewals.map(k=>({key:k,isRenewal:true})),...keys.map(k=>({key:k,isRenewal:false}))].sort((a,b)=>b.key.created_at.localeCompare(a.key.created_at)).slice(0,100).map(({key:k,isRenewal})=>{
   const kLimits=schoolPlanLimits(k);
   const planText=`<span class="pill ${kLimits.badgeClass}">${kLimits.planName}</span> ${safe(k.kind==='cortesia'?'Cortesia':'Paga')} · ${safe(k.validity_mode==='days'?k.validity_days+' dias':k.validity_mode==='date'?dateBR(k.expires_on):'Sem vencimento')}`;
   return row([
    safe(k.recipient_email),
    `<strong>${safe(isRenewal?schools.find(s=>s.id===k.school_id)?.name||'Escola removida':k.school_name)}</strong><div class="muted">${isRenewal?'Renovação':'Ativação inicial'}</div>`,
    planText,
    k.redeemed_at?'<span class="pill pill-signed">Utilizada</span>':k.revoked_at?'<span class="pill pill-void">Revogada</span>':'<span class="pill pill-sent">Disponível</span>',
    `<div class="actions"><span class="muted small">••••${safe(k.code_suffix)}</span>${!k.redeemed_at&&!k.revoked_at?`<button class="table-action-btn danger" data-action="${isRenewal?'revokeRenewal':'revokeKey'}" data-id="${safe(k.id)}">${ico('trash',14)} <span>Revogar</span></button>`:''}</div>`
   ]);
  }),'Nenhuma chave emitida.')}
 </section>
 <section class="panel">
  <div class="panel-head"><h2>Movimentações recentes</h2></div>
  ${table(['Data','Escola','Alteração','Observação'],ui.platformEvents.slice(0,35).map(ev=>row([new Date(ev.created_at).toLocaleString('pt-BR'),safe(schools.find(s=>s.id===ev.school_id)?.name||'—'),safe(ev.action.replaceAll('_',' ')),safe(ev.detail?.observacao||ev.detail?.plano?`Plano: ${ev.detail.plano}`:'—')])), 'Nenhuma movimentação.')}
 </section>`;
}
function teachersView(){
 const active=db.teachers.filter(t=>t.active!==false).length;
 const rows=db.teachers.slice().sort((a,b)=>(b.active!==false)-(a.active!==false)||a.name.localeCompare(b.name,'pt-BR'));
 const admins=resolveSchoolAdminsList();
 return `${heading('Equipe','Professores','Cadastre professores e gerencie o acesso deles à agenda.','<button class="btn" data-action="editTeacher">＋ Novo professor</button>')}
 <section class="panel">
  <div class="panel-head panel-controls">
   <h2>Equipe docente</h2>
   <div class="teacher-stats"><div><strong>${active}</strong><span>Ativos</span></div><div><strong>${rows.length-active}</strong><span>Inativos</span></div><div><strong>${rows.length}</strong><span>Total</span></div></div>
  </div>
  ${table(['Professor','E-mail','Situação','Ações'],rows.map(t=>{
   const adm=t.email?admins.find(a=>a.email&&a.email.toLowerCase()===t.email.toLowerCase()):null;
   const admBadge=adm?(adm.is_super?' <span class="pill pill-sent">Administrador Super</span>':' <span class="pill">Administrador</span>'):'';
   return row([
    `<b>${safe(t.name)}</b>${admBadge}`,t.email?`<a href="mailto:${safe(t.email)}">${safe(t.email)}</a>`:'<span class="muted">Não cadastrado</span>',
    `<span class="pill ${t.active!==false?'pill-signed':''}">${t.active!==false?'Ativo':'Inativo'}</span>`,
    teacherActionsMenu(t)
   ]);
  }),'Nenhum professor cadastrado.')}
 </section><p class="form-note">Se houver histórico vinculado, o professor será desativado em vez de apagado. Para habilitar administradores como professores, acesse <b>Configurações da escola → Administradores e permissões</b>.</p>`;
}
function teacherForm(id){const t=lookup('teachers',id)||{};showModal(`<div class="eyebrow">Equipe e ensino</div><h2>${id?'Editar professor':'Novo professor'}</h2><p class="modal-intro">Ao salvar, o professor fica disponível na escola. O convite por e-mail não é disparado automaticamente no cadastro — para convidá-lo à agenda docente, utilize o menu <b>Ações → Convidar para agenda</b>.</p><form id="teacherForm" data-id="${safe(id||'')}"><div class="form-grid">${input('Nome completo','name',t.name)}${input('E-mail profissional','email',t.email||'','email')}<label class="field wide"><span>Situação</span><select name="active"><option value="true" ${t.active!==false?'selected':''}>Ativo</option><option value="false" ${t.active===false?'selected':''}>Inativo</option></select></label></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn">Salvar professor</button></div></form>`);}
async function createInterviewInviteLink(leadId,teacherId){
 if(!lookup('leads',leadId))throw new Error('Lead não encontrado.');
 const isTeacher=!!lookup('teachers',teacherId)?.active;
 const isAdmin=resolveSchoolAdminsList().some(a=>a.user_id===teacherId);
 if(!isTeacher&&!isAdmin)throw new Error('Selecione um entrevistador válido (administrador ou professor ativo).');
 const {error:revokeError}=await sb.from('interview_invites').update({revoked_at:new Date().toISOString()}).eq('school_id',ui.schoolId).eq('lead_id',leadId).is('used_at',null).is('revoked_at',null);
 if(revokeError)throw revokeError;
 const token=randomToken(),digest=await sha256(token),expires=new Date(Date.now()+14*86400000).toISOString();
 const {error}=await sb.from('interview_invites').insert({school_id:ui.schoolId,lead_id:leadId,teacher_id:teacherId,token_hash:digest,expires_at:expires,created_by:ui.user.id});
 if(error)throw error;
 return location.href.split('#')[0]+'#entrevista/'+token;
}
function interviewInviteReady(link,leadId){
 const lead=lookup('leads',leadId);
 showModal(`<div class="fiche-popup"><div class="fiche-popup-symbol" aria-hidden="true">↗</div><div class="eyebrow">Convite gerado</div><h2>Link para o entrevistador</h2><p class="modal-intro">Envie este link para preencher a ficha de <b>${safe(lead?.name||'lead')}</b>.</p><div class="link-field" id="generatedLink">${safe(link)}</div><p class="form-note">O convite é individual, válido por 14 dias e pode ser usado uma única vez.</p><div class="form-footer"><button class="btn ghost" type="button" data-action="close">Fechar</button><button class="btn" type="button" data-action="copyInterviewLink">Copiar link</button></div></div>`);
}
async function inviteInterview(leadId){const l=lookup('leads',leadId),i=db.interviews.find(x=>x.lead_id===leadId);if(!l)return;
 const interviewer=i?.interviewer_teacher_id||i?.teacher_id;
 showModal(`<h2>Link para entrevistador</h2><p class="modal-intro">Ficha exclusiva para ${safe(l.name)}.</p><form id="inviteInterviewForm" data-lead="${leadId}"><label class="field"><span>Entrevistador</span><select name="teacher_id" required><option value="">Selecione</option>${interviewerOptions(interviewer)}</select></label><p class="notice">Link válido por 14 dias, só para este lead; pode ser usado uma vez para enviar a ficha.</p><div class="form-footer"><button class="btn">Gerar link da entrevista</button></div></form>`);
}

function studentCategory(s){
 const cs=db.contracts.filter(c=>c.student_id===s.id||c.student2_id===s.id);
 if(cs.some(c=>['active','scheduled'].includes(enrollmentState(c))))return 'active';
 if(cs.some(c=>enrollmentState(c)==='expired'))return 'expired';
 if(cs.some(c=>enrollmentState(c)==='closed'))return 'closed';
 return 'none';
}
function directoryView(){const list=db.students.filter(s=>[s.full_name,s.email,s.phone].join(' ').toLowerCase().includes(ui.search)&&studentCategory(s)===ui.studentTab);return `${heading('Cadastros','Alunos','Alunos ativos, expirados, antigos e sem contrato.',`<div class="actions"><button class="btn light" type="button" data-action="exportStudentsCSV">${ico('arrow',16)} Exportar CSV</button><button class="btn light" type="button" data-action="importStudents">${ico('plus',16)} Importar CSV</button><button class="btn" type="button" data-action="editStudent">${ico('plus',16)} Novo aluno</button></div>`)}<section class="panel"><div class="panel-head panel-controls"><div class="tabs">${[['active','Alunos ativos'],['expired','Expirados'],['closed','Alunos antigos'],['none','Sem matrícula']].map(([v,label])=>`<button class="btn ${ui.studentTab===v?'':'light'}" data-action="studentTab" data-tab="${v}">${label} <span class="tab-count">${db.students.filter(s=>studentCategory(s)===v).length}</span></button>`).join('')}</div><div class="toolbar"><input id="search" class="search" placeholder="Buscar nome, telefone ou e-mail" value="${safe(ui.search)}"></div></div>${table(['Nome / contato','Último curso / pacote','Professor','Horário atual','Ações'],list.map(s=>{const c=db.contracts.filter(c=>(c.student_id===s.id||c.student2_id===s.id)&&['signed','closed','superseded'].includes(c.status)).sort((a,b)=>b.created_at.localeCompare(a.created_at))[0];const enr=c?enrollmentForContract(c):null;const totalLessons=enr?.lessons_count??c?.terms?.lessons_count;const curCalSched=Array.isArray(s.calendar_slot_ids)&&s.calendar_slot_ids.length?calendar.scheduleForStudent(s):[];const curSchedText=curCalSched.length?formatSchedule(curCalSched):(s.current_schedule?.length||s.current_weekly_days?.length?formatSchedule(s.current_schedule,s.current_weekly_days,s.current_lesson_time):'—');return row([`<b>${safe(s.full_name)}</b><div class="muted">${safe(s.email||'—')} · ${safe(s.phone||'Sem telefone')}</div>`,c?`${safe(c.terms.course||'Inglês')} · ${safe(c.terms.package_name)}<div class="muted">${totalLessons} aulas</div>`:'Sem contrato',safe(lookup('teachers',s.calendar_teacher_id||c?.terms?.teacher_id)?.name||c?.terms?.teacher_name||'—'),safe(curSchedText),`<div class="actions"><button class="table-action-btn" data-action="studentDetail" data-id="${s.id}">${ico('profile',14)} <span>Ver perfil</span></button><button class="table-action-btn danger" data-action="removeStudent" data-id="${s.id}" title="Excluir aluno">${ico('trash',14)} <span>Excluir</span></button></div>`]);}),'Nenhum aluno neste grupo.')}</section>`;}
function renderStudentScheduleHost(teacherId,selectedSlotIds=[]){
 return calendar.studentSchedulePicker(teacherId,selectedSlotIds);
}
async function studentForm(id){
 let s={};
 if(id){
  closeModal();
  const {data:fresh,error}=await sb.from('students').select('*').eq('school_id',ui.schoolId).eq('id',id).maybeSingle();
  if(error||!fresh){toast('Aluno não encontrado para edição.',true);return;}
  s=fresh;
  const idx=(db.students||[]).findIndex(x=>x.id===id);
  if(idx>=0)db.students[idx]=fresh;else (db.students=db.students||[]).push(fresh);
 }
 const minor=Boolean(s.is_minor||s.guardian_name||s.guardian_cpf);
 const v6Contract=id?db.contracts.find(c=>(c.student_id===id||c.student2_id===id)&&c.terms?.calendar_v6&&['signed','pre_enrolled','ready_manual'].includes(c.status)):null;
 const curTeacher=s.calendar_teacher_id||v6Contract?.terms?.teacher_id||'';
 const editSchedule=v6Contract?`<div class="student-calendar-state"><strong>Horário controlado pelo calendário</strong><span>${safe(formatSchedule(calendar.scheduleForContract(v6Contract)))}</span><span>Para alterar aulas, abra o calendário do professor.</span></div>`:`<div id="studentScheduleHost">${renderStudentScheduleHost(curTeacher,s.calendar_slot_ids||[])}</div>`;
 const formTitle=id?`Editar aluno — ${safe(s.full_name||'Cadastro')}`:'Novo aluno';
 showModal(`<h2>${formTitle}</h2><p class="modal-intro">Apenas o nome completo é obrigatório para cadastrar. Telefone (nacional ou internacional com +DDI), data de nascimento, CPF e endereço podem ser preenchidos ou completados depois.</p><form id="studentForm" data-id="${id||''}" data-loaded-id="${id||''}" autocomplete="off"><div class="form-grid">${input('Nome completo','full_name',s.full_name)}${input('Telefone / WhatsApp (opcional, aceita +DDI)','phone',s.phone,'tel',false)}${input('CPF','cpf',s.cpf,'text',false)}${input('E-mail','email',s.email,'email',false)}${input('Nascimento (opcional)','birth_date',s.birth_date,'date',false)}${input('CEP','cep',s.cep,'text',false)}<div class="wide">${input('Endereço completo','address',s.address,'text',false)}</div><label class="field wide checkrow"><input type="checkbox" name="is_minor" id="studentMinor" ${minor?'checked':''}> Menor de idade com responsável legal</label></div><div id="guardianFields">${guardianHTML(s,minor)}</div><h3 class="form-section">Professor responsável</h3><label class="field"><span>Professor (opcional até a matrícula)</span><select name="calendar_teacher_id" id="studentTeacherSelect" ${v6Contract?'disabled':''}><option value="">Definir depois</option>${options(db.teachers.filter(t=>t.active),curTeacher)}</select></label><h3 class="form-section">${v6Contract?'Horários da agenda':'Horários semanais do professor'}</h3>${editSchedule}
 ${!id?`<div class="wide" style="margin-top:14px;padding:12px;background:var(--bg-card,#f8fafc);border:1px solid var(--border,#e2e8f0);border-radius:8px">
  <strong style="font-size:13px;display:block;margin-bottom:8px">Ação após salvar o aluno:</strong>
  <div style="display:flex;flex-direction:column;gap:8px">
   <label class="checkrow"><input type="radio" name="after_create" value="none" checked> Apenas salvar o aluno (sem matrícula)</label>
   <label class="checkrow"><input type="radio" name="after_create" value="new"> Salvar cadastro e preparar nova matrícula</label>
   <label class="checkrow"><input type="radio" name="after_create" value="ongoing"> Salvar cadastro e cadastrar matrícula em andamento (já iniciada antes da implantação)</label>
  </div>
 </div>`:''}
 <div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Salvar cadastro</button></div></form>`);
}
function existingGuardiansOptionsHTML(excludeStudentId='',priorityStudentId=''){
 const seen=new Set();
 const list=[];
 const pri=priorityStudentId?lookup('students',priorityStudentId):null;
 const pushGuardian=(st,isPri=false)=>{
  const gName=(st?.guardian_name||'').trim();
  if(!gName)return;
  const gCpf=onlyDigits(st.guardian_cpf||'');
  const key=gCpf||gName.toLowerCase();
  if(seen.has(key))return;
  seen.add(key);
  list.push({studentId:st.id,gName,gCpf:st.guardian_cpf||'',stName:st.full_name||'',isPri});
 };
 if(pri)pushGuardian(pri,true);
 (db.students||[]).forEach(st=>{
  if(st.id===excludeStudentId)return;
  pushGuardian(st,false);
 });
 if(!list.length)return '';
 return `<label class="field wide"><span>Aproveitar responsável já cadastrado (opcional)</span><select data-guardian-picker><option value="">— Digitar novo responsável manualmente —</option>${list.map(item=>`<option value="${safe(item.studentId)}">${item.isPri?'★ Mesmo responsável de '+safe(item.stName)+': ':''}${safe(item.gName)}${item.gCpf?' (CPF: '+safe(item.gCpf)+')':''}${!item.isPri&&item.stName?' · Resp. de '+safe(item.stName):''}</option>`).join('')}</select></label>`;
}
function updateDuoEnrollmentView(form){
 if(!form||!['manualEnrollmentForm','renewForm'].includes(form.id))return;
 const isDuo=(form.elements.class_type?.value||form.elements.enrollment_modality?.value)==='dupla';
 const duoSec=form.querySelector('#manualDuoSection, #duoPartnerContainer');
 if(duoSec)duoSec.style.display=isDuo?'':'none';
 const s1=lookup('students',form.dataset.student);
 const s1Minor=Boolean(s1?.is_minor||s1?.guardian_name||s1?.guardian_cpf||form.dataset.s1Minor==='true');
 const duoMode=form.elements.student2_mode?.value||form.elements.student2_source?.value||'search';
 const s2Id=form.elements.student2_id?.value;
 const s2=s2Id?lookup('students',s2Id):null;
 form.dataset.kind=isDuo?'dupla':(s1Minor?'menor':'individual');
 const pkgSelect=form.elements.package_id;
 let autoMatchedPkg=null;
 if(pkgSelect){
  const curVal=pkgSelect.value;
  const curPkg=lookup('packages',curVal);
  const filtered=isDuo?db.packages.filter(p=>p.active&&p.kind==='dupla'):db.packages.filter(p=>p.active&&p.kind!=='dupla');
  let targetVal=filtered.some(p=>p.id===curVal)?curVal:'';
  const mode=form.elements.enrollment_mode?.value||'package';
  if(!targetVal&&mode==='package'&&filtered.length){
   const curLessons=Number(form.elements.lessons_count?.value||curPkg?.lessons_count||0);
   const curFreq=Number(form.elements.weekly_frequency?.value||curPkg?.weekly_frequency||0);
   const matched=filtered.find(p=>Number(p.lessons_count)===curLessons&&Number(p.weekly_frequency)===curFreq)||filtered.find(p=>Number(p.lessons_count)===curLessons)||filtered[0];
   if(matched&&(curVal||form.id==='renewForm')){
    targetVal=matched.id;
    autoMatchedPkg=matched;
   }
  }
  const firstOpt=(form.id==='renewForm'&&mode!=='package')?weeksOrCustom():'<option value="">Selecione um pacote cadastrado</option>';
  pkgSelect.innerHTML=firstOpt+options(filtered,targetVal);
  if(autoMatchedPkg){
   onPackageSelection(form,autoMatchedPkg);
  }
 }
 const contractSelect=form.elements.type_option;
 if(contractSelect){
  const curType=contractSelect.value;
  contractSelect.innerHTML=contractOptions(form.dataset.kind,form.elements.package_id?.value,curType);
  renderContractExtra();
 }
 if(isDuo){
  const existingField=form.querySelector('#student2ExistingField');
  const newFields=form.querySelector('#student2NewFields');
  if(existingField&&newFields){
   existingField.style.display=duoMode==='existing'?'':'none';
   newFields.style.display=duoMode==='new'?'':'none';
  }
  const signerSelect=form.elements.signer_student_index;
  const warningBox=form.querySelector('#manualDuoWarning');
  let s2Name='Aluno 2',s2Minor=false,s2GName='';
  if(duoMode==='new'){
   s2Name=(form.elements.student2_new_name?.value||form.elements.s2_full_name?.value||'').trim()||'Aluno 2';
   const s2BDate=form.elements.student2_new_birth_date?.value||form.elements.s2_birth_date?.value||'';
   let minorByAge=false;
   if(s2BDate&&/^\d{4}-\d{2}-\d{2}$/.test(s2BDate)){
    const [y,m,d]=today().split('-').map(Number),[yy,mm,dd]=s2BDate.split('-').map(Number);
    const age=y-yy-(m<mm||(m===mm&&d<dd)?1:0);
    minorByAge=age<18;
   }
   s2Minor=Boolean(form.elements.student2_new_is_minor?.checked||minorByAge||(form.elements.s2_guardian_name?.value||'').trim());
   s2GName=(form.elements.student2_new_guardian_name?.value||form.elements.s2_guardian_name?.value||'').trim();
   const gBox=form.querySelector('#s2NewGuardianFields');
   if(gBox&&!form.elements.student2_new_is_minor)gBox.style.display=s2Minor?'':'none';
  }else if(s2){
   s2Name=s2.full_name;
   s2Minor=Boolean(s2.is_minor||s2.guardian_name||s2.guardian_cpf);
   s2GName=s2.guardian_name||'';
  }
  if(signerSelect){
   const curSigner=signerSelect.value||'1';
   const s1G=(s1?.guardian_name||'').trim();
   const s2G=(s2GName||'').trim();
   const sameGuardian=Boolean(s1Minor&&s2Minor&&((s1G&&s2G&&s1G.toLowerCase()===s2G.toLowerCase())||(s1G&&!s2G)||(!s1G&&s2G)));
   const sharedGName=s1G||s2G||'Responsável legal';
   const s1Label=s1Minor?`Responsável legal de ${safe(s1?.full_name||'1º aluno')}${s1G?` (${safe(s1G)})`:''}`:`${safe(s1?.full_name||'1º aluno')} (1º aluno · maior de idade)`;
   const s2Label=s2Minor?`Responsável legal de ${safe(s2Name)}${s2G?` (${safe(s2G)})`:''}`:`${safe(s2Name)} (2º aluno · maior de idade)`;
   const bothLabel=sameGuardian
    ? `Ambos representados pelo mesmo responsável (${safe(sharedGName)})`
    : `Ambos os contratantes (${s1Label} e ${s2Label})`;
   const effectiveSigner=(sameGuardian&&!signerSelect.dataset.userPicked)?'both':curSigner;
   signerSelect.innerHTML=`<option value="both" ${effectiveSigner==='both'?'selected':''}>${bothLabel}</option><option value="1" ${effectiveSigner==='1'?'selected':''}>1º signatário: ${s1Label}</option><option value="2" ${effectiveSigner==='2'?'selected':''}>1º signatário: ${s2Label}</option>`;
  }
  if(warningBox){
   if((duoMode==='search'||duoMode==='existing')&&s2){
    const activeStatus=['signed','pre_enrolled','ready_manual','draft','sent'];
    const s1Contracts=db.contracts.filter(c=>c.student_id===s1?.id&&activeStatus.includes(c.status));
    const s2Contracts=db.contracts.filter(c=>c.student_id===s2.id&&activeStatus.includes(c.status));
    const warnings=[];
    if(s1Contracts.length)warnings.push(`${safe(s1.full_name)} possui ${s1Contracts.length} contrato(s) ativo(s) ou em andamento.`);
    if(s2Contracts.length)warnings.push(`${safe(s2.full_name)} possui ${s2Contracts.length} contrato(s) ativo(s) ou em andamento.`);
    if(warnings.length){
     warningBox.innerHTML=`<div class="notice" style="margin-top:10px"><p><strong>Atenção à migração:</strong> ${warnings.join(' ')}<br>Ao confirmar esta matrícula em dupla, os contratos individuais anteriores ativos serão automaticamente encerrados.</p></div>`;
    }else{
     warningBox.innerHTML='';
    }
   }else{
    warningBox.innerHTML='';
   }
  }
 }
 if(form.querySelector('.cal-enrollment')){
  calendar.autoPreview(form);
 }
}

function setupManualDuoHandlers(f, s1){
 if(!f)return;
 const modeInput = f.querySelector('#manualDuoMode');
 const s2IdInput = f.querySelector('#manualDuoStudent2Id');
 const btnSearch = f.querySelector('#btnDuoModeSearch');
 const btnNew = f.querySelector('#btnDuoModeNew');
 const boxSearch = f.querySelector('#duoStudentSearchBox');
 const boxNew = f.querySelector('#duoStudentNewBox');
 const searchInput = f.querySelector('#manualDuoSearchInput');
 const searchResults = f.querySelector('#manualDuoSearchResults');
 const selectedCard = f.querySelector('#manualDuoSelectedCard');
 const searchFieldWrapper = f.querySelector('#duoSearchFieldWrapper');
 const minorCheckbox = f.querySelector('#s2NewIsMinor');
 const guardianFields = f.querySelector('#s2NewGuardianFields');
 const newNameInput = f.querySelector('#s2NewName') || f.elements.s2_full_name;
 const s2BirthInput = f.querySelector('#s2NewBirthDate') || f.elements.s2_birth_date;

 function setMode(mode){
  if(modeInput) modeInput.value = mode;
  if(mode === 'new'){
   if(btnNew) btnNew.className = 'btn mini';
   if(btnSearch) btnSearch.className = 'btn mini light';
   if(boxSearch) boxSearch.style.display = 'none';
   if(boxNew) boxNew.style.display = '';
   if(s2IdInput) s2IdInput.value = '';
   newNameInput?.focus();
  } else {
   if(btnSearch) btnSearch.className = 'btn mini';
   if(btnNew) btnNew.className = 'btn mini light';
   if(boxNew) boxNew.style.display = 'none';
   if(boxSearch) boxSearch.style.display = '';
   searchInput?.focus();
  }
  updateDuoEnrollmentView(f);
 }

 btnSearch?.addEventListener('click', () => setMode('search'));
 btnNew?.addEventListener('click', () => setMode('new'));

 minorCheckbox?.addEventListener('change', e => {
  if(guardianFields) guardianFields.style.display = e.target.checked ? '' : 'none';
  updateDuoEnrollmentView(f);
 });

 s2BirthInput?.addEventListener('change', () => {
  const val = s2BirthInput.value;
  if(val && /^\d{4}-\d{2}-\d{2}$/.test(val)){
   const [y,m,d]=today().split('-').map(Number),[yy,mm,dd]=val.split('-').map(Number);
   const age=y-yy-(m<mm||(m===mm&&d<dd)?1:0);
   if(age<18 && minorCheckbox){
    minorCheckbox.checked = true;
    if(guardianFields) guardianFields.style.display = '';
   }
  }
  updateDuoEnrollmentView(f);
 });

 newNameInput?.addEventListener('input', () => updateDuoEnrollmentView(f));
 f.elements.s2_guardian_name?.addEventListener('input', () => updateDuoEnrollmentView(f));
 f.elements.student2_new_guardian_name?.addEventListener('input', () => updateDuoEnrollmentView(f));
 f.elements.signer_student_index?.addEventListener('change', e => { e.target.dataset.userPicked = '1'; });

 function selectStudent(student){
  if(s2IdInput) s2IdInput.value = student.id;
  if(searchResults) searchResults.style.display = 'none';
  if(searchFieldWrapper) searchFieldWrapper.style.display = 'none';
  const stMinor = Boolean(student.is_minor || student.guardian_name || student.guardian_cpf);
  if(selectedCard){
   selectedCard.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:10px 14px">
     <div>
      <strong style="color:#166534">${safe(student.full_name)}</strong>
      <span class="pill pill-signed" style="margin-left:6px">${stMinor ? 'Menor de idade' : 'Maior de idade'}</span>
      <div class="muted" style="font-size:12px">${safe(student.phone || 'Sem telefone')}${student.cpf ? ' · CPF: ' + safe(student.cpf) : ''}${stMinor && student.guardian_name ? ' · Resp.: ' + safe(student.guardian_name) : ''}</div>
     </div>
     <button type="button" class="btn mini ghost" id="btnDuoChange">Trocar aluno</button>
    </div>`;
   selectedCard.style.display = '';
   f.querySelector('#btnDuoChange')?.addEventListener('click', () => {
    if(s2IdInput) s2IdInput.value = '';
    selectedCard.style.display = 'none';
    if(searchFieldWrapper) searchFieldWrapper.style.display = '';
    if(searchInput){ searchInput.value = ''; searchInput.focus(); }
    updateDuoEnrollmentView(f);
   });
  }
  updateDuoEnrollmentView(f);
 }

 searchInput?.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  if(!query){
   if(searchResults){ searchResults.style.display = 'none'; searchResults.innerHTML = ''; }
   return;
  }
  const pool = db.students.filter(x => x.id !== s1.id && x.active !== false);
  const matches = pool.filter(x => [x.full_name, x.cpf, x.phone, x.email].filter(Boolean).some(v => v.toLowerCase().includes(query))).slice(0, 8);
  if(!matches.length){
   if(searchResults){
    searchResults.innerHTML = `
     <div style="padding:10px 14px;color:var(--text-muted,#64748b);font-size:13px;display:flex;align-items:center;justify-content:space-between">
      <span>Nenhum aluno encontrado</span>
      <button type="button" class="btn mini light" id="btnSearchGoNew">＋ Cadastrar novo</button>
     </div>`;
    searchResults.style.display = '';
    searchResults.querySelector('#btnSearchGoNew')?.addEventListener('click', () => {
     searchResults.style.display = 'none';
     setMode('new');
     if(newNameInput) newNameInput.value = searchInput.value;
     updateDuoEnrollmentView(f);
    });
   }
   return;
  }
  if(searchResults){
   searchResults.innerHTML = matches.map(m => {
    const mMinor = Boolean(m.is_minor || m.guardian_name || m.guardian_cpf);
    return `
    <div class="search-duo-item" data-id="${m.id}" style="padding:8px 14px;cursor:pointer;border-bottom:1px solid #f1f5f9;display:flex;justify-content:space-between;align-items:center">
     <div>
      <b>${safe(m.full_name)}</b>
      <span class="muted" style="font-size:12px;margin-left:6px">${mMinor ? 'Menor' : 'Maior'}</span>
      <div class="muted" style="font-size:11px">${safe(m.phone || 'Sem telefone')}${m.cpf ? ' · ' + safe(m.cpf) : ''}</div>
     </div>
     <span class="btn mini light">Selecionar</span>
    </div>
   `;}).join('');
   searchResults.style.display = '';
   searchResults.querySelectorAll('.search-duo-item').forEach(el => {
    el.addEventListener('click', () => {
     const st = lookup('students', el.dataset.id);
     if(st) selectStudent(st);
    });
   });
  }
 });
}

async function estimateOngoingBalance(form){
 if(!form)return;
 const teacherId=form.elements.teacher_id?.value;
 if(!teacherId){toast('Selecione o professor primeiro.',true);form.elements.teacher_id?.focus();return;}
 const startDate=form.elements.start_date?.value;
 const cutoverDate=form.elements.schedule_from_date?.value||today();
 const contracted=Number(form.elements.lessons_count?.value||0);
 if(!startDate){toast('Informe a data de início original.',true);form.elements.start_date?.focus();return;}
 if(!contracted||contracted<1){toast('Informe o total de aulas contratadas.',true);form.elements.lessons_count?.focus();return;}
 const selectedSlots=[...form.querySelectorAll('input[name="cal_slot"]:checked')].map(x=>x.value);
 if(!selectedSlots.length){toast('Selecione os horários da semana do aluno na grade.',true);return;}
 const freq=selectedSlots.length;
 const box=form.querySelector('#ongoingEstimateResultBox');
 if(box){box.style.display='';box.innerHTML='<div class="muted small">Calculando estimativa pelo calendário escolar...</div>';}
 try{
  const {data,error}=await sb.rpc('calendar_estimate_remaining',{
   p_school:ui.schoolId,
   p_teacher:teacherId,
   p_slots:selectedSlots,
   p_weekly_frequency:freq,
   p_start:startDate,
   p_cutover:cutoverDate,
   p_contracted:contracted
  });
  if(error)throw error;
  if(box){
   const est=data.estimate;
   const valid=data.valid;
   const skipped=data.skipped;
   const noBlocks=data.no_blocks_warning;
   const skippedList=Array.isArray(data.skipped_dates)?data.skipped_dates:[];
   let skippedHtml='';
   if(skippedList.length){
    skippedHtml=`<div style="margin-top:8px;max-height:120px;overflow-y:auto;background:#fff;border:1px solid #cbd5e1;border-radius:4px;padding:6px;font-size:12px">
     <div style="font-weight:600;margin-bottom:4px;color:#334155">Aulas não realizadas (feriados e recessos):</div>
     ${skippedList.map(item=>`<div>• ${dateBR(item.date)} ${item.time?item.time+' ':''}— ${safe(item.reason||'Recesso')} (${item.scope==='school'?'Toda a escola':safe(item.teacher_name||'Professor')})</div>`).join('')}
    </div>`;
   }
   box.innerHTML=`<div class="card" style="padding:12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;font-size:13px">
    <div style="font-weight:600;color:#166534;margin-bottom:4px">Memória de cálculo da estimativa:</div>
    <div>• Período histórico: <strong>${dateBR(data.period_from)} a ${dateBR(data.period_to)}</strong></div>
    <div>• Ocorrências de aula no período: <strong>${data.occurrences}</strong> aula(s)</div>
    <div>• Aulas puladas por feriados/recessos passados: <strong>${skipped}</strong></div>
    <div>• Aulas estimadas já realizadas no passado: <strong>${valid}</strong></div>
    <div>• Saldo restante sugerido: <strong>${est}</strong> de <strong>${contracted}</strong> contratadas</div>
    ${skippedHtml}
    ${noBlocks?'<div style="color:#b45309;margin-top:6px">⚠ Nenhum recesso passado encontrado. Para uma estimativa mais exata, registre os recessos em Calendário de aulas > Bloqueios > + Bloquear período (aceita datas passadas).</div>':''}
    <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">
     <button type="button" class="btn mini" id="btnApplySuggestedBalance">Aplicar saldo sugerido (${est} aulas)</button>
     <button type="button" class="btn mini ghost" id="btnDiscardSuggestedBalance">Descartar</button>
    </div>
   </div>`;
   box.querySelector('#btnApplySuggestedBalance')?.addEventListener('click',()=>{
    if(form.elements.remaining_lessons)form.elements.remaining_lessons.value=est;
    if(form.elements.lessons_done_before)form.elements.lessons_done_before.value=valid;
    if(form.elements.remaining_source)form.elements.remaining_source.value='calendar_estimate';
    form._appliedEstimateMemory=data;
    calendar.autoPreview(form);
    toast(`Saldo de ${est} aulas aplicado (origem: estimativa).`);
   });
   box.querySelector('#btnDiscardSuggestedBalance')?.addEventListener('click',()=>{
    box.style.display='none';
    box.innerHTML='';
   });
  }
 }catch(err){
  if(box)box.innerHTML=`<div class="onb-error">${safe(err?.message||String(err))}</div>`;
 }
}

function setupManualOngoingHandlers(form){
 if(!form||form.id!=='manualEnrollmentForm')return;
 const radios=form.querySelectorAll('input[name="enrollment_origin"]');
 const ongoingSec=form.querySelector('#ongoingEnrollmentSection');
 const contractTypeField=form.querySelector('#manualContractType')?.closest('.field');
 const submitBtn=form.querySelector('button[type="submit"]');
 const updateUI=()=>{
  const isOngoing=form.querySelector('input[name="enrollment_origin"]:checked')?.value==='ongoing'||form.elements.enrollment_origin?.value==='ongoing';
  if(ongoingSec)ongoingSec.style.display=isOngoing?'block':'none';
  if(contractTypeField)contractTypeField.style.display=isOngoing?'none':'block';
  if(form.elements.remaining_lessons){
   form.elements.remaining_lessons.required=isOngoing;
   form.elements.remaining_lessons.min='0';
  }
  if(form.elements.total_amount)form.elements.total_amount.required=!isOngoing;
  if(form.elements.installment_amount)form.elements.installment_amount.required=!isOngoing;
  if(form.elements.first_due_date)form.elements.first_due_date.required=!isOngoing;
  if(form.elements.start_date){
   const startLabel=form.elements.start_date.closest('.field')?.querySelector('span');
   if(startLabel)startLabel.textContent=isOngoing?'Início original do contrato *':'Início';
   if(isOngoing){form.elements.start_date.readOnly=false;form.elements.start_date.required=true;}
  }
  if(form.elements.end_date){
   form.elements.end_date.readOnly=!isOngoing && form.elements.enrollment_mode?.value!=='recurrence';
   form.elements.end_date.required=isOngoing||form.elements.enrollment_mode?.value==='recurrence';
   form.elements.end_date.placeholder=isOngoing?'Data final contratual':'Calculado pelas aulas';
   const endLabel=form.elements.end_date.closest('.field')?.querySelector('span');
   if(endLabel)endLabel.textContent=isOngoing?'Data de término do contrato *':'Data de término do contrato';
  }
  if(submitBtn){
   submitBtn.textContent=isOngoing?'Revisar matrícula em andamento':'Salvar dados e preparar contrato';
  }
  calendar.autoPreview(form);
 };
 radios.forEach(r=>r.addEventListener('change',updateUI));
 const btnEst=form.querySelector('#btnEstimateOngoingBalance');
 btnEst?.addEventListener('click',()=>estimateOngoingBalance(form));

 const updateDoneBefore=()=>{
  const tot=Number(form.elements.lessons_count?.value||0);
  const rem=Number(form.elements.remaining_lessons?.value||0);
  if(form.elements.lessons_done_before&&tot>0&&rem>0){
   form.elements.lessons_done_before.value=Math.max(0,tot-rem);
  }
 };
 form.elements.start_date?.addEventListener('input',()=>{form.dataset.startManuallySet='1';});
 form.elements.lessons_count?.addEventListener('input',updateDoneBefore);
 form.elements.remaining_lessons?.addEventListener('input',()=>{
  updateDoneBefore();
  if(form.elements.remaining_source)form.elements.remaining_source.value='manual';
  calendar.autoPreview(form);
 });
 form.elements.schedule_from_date?.addEventListener('change',()=>{
  calendar.autoPreview(form);
 });
 updateUI();
}

function renderOngoingReviewStep(f,baseTerms,plannedTerms,preview){
 const s=lookup('students',f.dataset.student);
 const teacher=lookup('teachers',baseTerms.teacher_id);
 const isDuo=f.elements.class_type?.value==='dupla';
 const student2=isDuo?(f.elements.student2_mode?.value==='new'?{full_name:f.elements.student2_new_name?.value}:lookup('students',f.elements.student2_id?.value)):null;
 const studentNames=isDuo&&student2?`${s?.full_name||'Aluno 1'} & ${student2?.full_name||'Aluno 2'}`:(s?.full_name||'Aluno');
 const fitCount=preview.fit_count??preview.total??baseTerms.remaining_lessons;
 const overflowCount=preview.overflow_count??Math.max(0,baseTerms.remaining_lessons-fitCount);
 const firstLessonDate=preview.lessons?.[0]?.date||baseTerms.schedule_from_date;
 const lastLessonDate=preview.last_date_in_contract||preview.end_date||baseTerms.end_date;
 const currentPolicy=baseTerms.overflow_policy==='schedule_after_end'?'schedule_after_end':'to_reschedule';

 const grid=f.querySelector('.form-grid');
 if(grid)grid.style.display='none';
 const existingFooter=f.querySelector('.form-footer');
 if(existingFooter)existingFooter.style.display='none';

 let reviewBox=f.querySelector('#ongoingReviewBox');
 if(!reviewBox){
  reviewBox=document.createElement('div');
  reviewBox.id='ongoingReviewBox';
  f.appendChild(reviewBox);
 }
 reviewBox.style.display='block';

 let overflowCard='';
 if(overflowCount>0){
  overflowCard=`<div class="card" style="margin:16px 0;padding:14px;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px">
   <div style="font-weight:700;color:#b45309;margin-bottom:6px;display:flex;align-items:center;gap:6px">
    <span>⚠ Sobraram ${overflowCount} aula(s) que não cabem até o fim do contrato em ${dateBR(baseTerms.end_date)}. O que fazer com elas?</span>
   </div>
   <p style="margin:0 0 10px 0;font-size:13px;color:#78350f">
    O aluno possui <strong>${baseTerms.remaining_lessons} aula(s) restante(s)</strong>, mas cabem <strong>${fitCount} aula(s)</strong> até o término (${dateBR(baseTerms.end_date)}).
   </p>
   <label class="field wide" style="margin-bottom:8px">
    <span style="font-weight:600">Destino das aulas excedentes *</span>
    <select id="reviewOverflowPolicy" class="input" style="width:100%">
     <option value="to_reschedule" ${currentPolicy==='to_reschedule'?'selected':''}>Deixar em A reagendar (sem data)</option>
     <option value="schedule_after_end" ${currentPolicy==='schedule_after_end'?'selected':''}>Agendar após o término do contrato</option>
    </select>
   </label>
  </div>`;
 }

 const isExcessive = baseTerms.remaining_lessons > baseTerms.lessons_count || ((baseTerms.lessons_done_before||0) + baseTerms.remaining_lessons) > baseTerms.lessons_count;
 let excessiveCard = '';
 if(isExcessive){
  excessiveCard = `<div class="card" style="margin:16px 0;padding:14px;background:#fef2f2;border:1px solid #f87171;border-radius:8px">
   <div style="font-weight:700;color:#991b1b;margin-bottom:6px">⚠ Atenção: Saldo de aulas maior que o total contratado</div>
   <p style="margin:0 0 10px 0;font-size:13px;color:#7f1d1d">
    O saldo restante informado (<strong>${baseTerms.remaining_lessons}</strong>) somado às aulas já realizadas (<strong>${baseTerms.lessons_done_before||0}</strong>) ultrapassa o total de aulas contratadas (<strong>${baseTerms.lessons_count}</strong>).
   </p>
   <label class="checkrow" style="font-weight:600;color:#991b1b">
    <input type="checkbox" id="confirmExcessiveBalance"> Confirmo que este saldo maior que o contrato está correto e desejo prosseguir
   </label>
  </div>`;
 }

 const scheduleList=Array.isArray(plannedTerms?.lesson_schedule)&&plannedTerms.lesson_schedule.length?plannedTerms.lesson_schedule:(Array.isArray(baseTerms.lesson_schedule)?baseTerms.lesson_schedule:[]);
 const scheduleText=scheduleList.length?scheduleList.map(x=>`${days[Number(x.day)]||''} ${String(x.time||'').slice(0,5)} (${Number(x.duration_minutes)||60} min)`).join(' · '):'—';
 const hasCustomFirst=Boolean(baseTerms.has_custom_first_installment&&baseTerms.first_installment_amount!=null&&baseTerms.first_installment_amount!=='');
 const hasRemInst=baseTerms.remaining_installments!=null&&baseTerms.remaining_installments!=='';
 const hasNextDue=Boolean(baseTerms.next_due_date);

 reviewBox.innerHTML=`
  <div style="padding:4px 0 12px 0">
   <div style="display:inline-block;padding:2px 8px;border-radius:4px;background:#e0e7ff;color:#3730a3;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px">Etapa 2 de 2 · Revisão antes de ativar</div>
   <h3 style="margin:0 0 4px 0;font-size:17px">Conferência dos dados de implantação</h3>
   <p class="muted" style="margin:0 0 14px 0;font-size:13px">Revise o encaixe do saldo, horários, vigência e valores antes de gerar os agendamentos no sistema.</p>
  </div>

  <div class="card" style="padding:14px;background:var(--bg-card,#f8fafc);border:1px solid var(--border,#cbd5e1);border-radius:8px;font-size:13px">
   <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
    <div><span class="muted" style="display:block;font-size:12px">Aluno / Turma</span><strong>${safe(studentNames)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Professor</span><strong>${safe(teacher?.name||baseTerms.teacher_name||'—')}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Pacote</span><strong>${safe(baseTerms.package_name||'Personalizado')}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Horários</span><strong>${safe(scheduleText)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Vigência original do contrato</span><strong>${dateBR(baseTerms.start_date)} até ${dateBR(baseTerms.end_date)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Agendar a partir de (corte)</span><strong>${dateBR(baseTerms.schedule_from_date)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Aulas contratadas</span><strong>${baseTerms.lessons_count} aulas</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Realizadas antes do corte</span><strong>${baseTerms.lessons_done_before} aulas</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Saldo a agendar</span><strong>${baseTerms.remaining_lessons} aulas</strong> <small class="muted">(${baseTerms.remaining_source==='calendar_estimate'?'Estimado pelo sistema':'Informado pela escola'})</small></div>
    <div><span class="muted" style="display:block;font-size:12px">Aulas que cabem no contrato</span><strong style="color:#166534">${fitCount} aulas</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Aulas excedentes</span><strong style="color:${overflowCount>0?'#b45309':'#334155'}">${overflowCount} aula(s)</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Primeira aula no sistema</span><strong>${dateBR(firstLessonDate)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Última aula regular</span><strong>${dateBR(lastLessonDate)}</strong></div>
   </div>
  </div>

  <div class="card" style="margin-top:12px;padding:14px;background:var(--bg-card,#f8fafc);border:1px solid var(--border,#cbd5e1);border-radius:8px;font-size:13px">
   <div style="font-weight:700;margin-bottom:8px;font-size:13px">Valores (somente registro)</div>
   <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
    <div><span class="muted" style="display:block;font-size:12px">Valor total</span><strong>${money(baseTerms.total_amount)}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">Número de parcelas</span><strong>${safe(String(Number(baseTerms.installments)||1))}</strong></div>
    <div><span class="muted" style="display:block;font-size:12px">${hasCustomFirst?'Demais parcelas':'Valor da parcela'}</span><strong>${money(baseTerms.installment_amount)}</strong></div>
    ${hasCustomFirst?`<div><span class="muted" style="display:block;font-size:12px">1ª parcela</span><strong>${money(baseTerms.first_installment_amount)}</strong></div>`:''}
    ${hasRemInst?`<div><span class="muted" style="display:block;font-size:12px">Parcelas restantes</span><strong>${safe(String(baseTerms.remaining_installments))}</strong></div>`:''}
    ${hasNextDue?`<div><span class="muted" style="display:block;font-size:12px">Próximo vencimento</span><strong>${dateBR(baseTerms.next_due_date)}</strong></div>`:''}
   </div>
  </div>

  ${overflowCard}
  ${excessiveCard}

  <div class="form-footer" style="margin-top:20px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
   <button type="button" class="btn ghost" id="btnBackToFormEdit">← Voltar e editar dados</button>
   <button type="button" class="btn" id="btnConfirmActivateOngoing">Ativar matrícula em andamento</button>
  </div>
 `;

 reviewBox.querySelector('#btnBackToFormEdit')?.addEventListener('click',()=>{
  reviewBox.style.display='none';
  if(grid)grid.style.display='';
  if(existingFooter)existingFooter.style.display='';
 });

 reviewBox.querySelector('#btnConfirmActivateOngoing')?.addEventListener('click',()=>{
  if(isExcessive && !reviewBox.querySelector('#confirmExcessiveBalance')?.checked){
   toast('Confirme que o saldo maior que o total contratado está correto marcando a caixa de seleção.', true);
   return;
  }
  const selPolicy=reviewBox.querySelector('#reviewOverflowPolicy');
  if(selPolicy&&f.elements.overflow_policy){
   f.elements.overflow_policy.value=selPolicy.value;
  }
  const teacherVal=f.elements.teacher_id?.value;
  if(!teacherVal){
   reviewBox.style.display='none';if(grid)grid.style.display='';if(existingFooter)existingFooter.style.display='';f.dataset.reviewed='0';
   toast('Selecione o professor antes de ativar.', true);f.elements.teacher_id?.focus();return;
  }
  const startVal=f.elements.start_date?.value;
  if(!startVal){
   reviewBox.style.display='none';if(grid)grid.style.display='';if(existingFooter)existingFooter.style.display='';f.dataset.reviewed='0';
   toast('Informe a data de início original.', true);f.elements.start_date?.focus();return;
  }
  const endVal=f.elements.end_date?.value;
  if(!endVal){
   reviewBox.style.display='none';if(grid)grid.style.display='';if(existingFooter)existingFooter.style.display='';f.dataset.reviewed='0';
   toast('Informe a data de término do contrato.', true);f.elements.end_date?.focus();return;
  }
  const remVal=f.elements.remaining_lessons?.value;
  if(remVal===''||remVal==null||Number.isNaN(Number(remVal))||Number(remVal)<0){
   reviewBox.style.display='none';if(grid)grid.style.display='';if(existingFooter)existingFooter.style.display='';f.dataset.reviewed='0';
   toast('Informe o saldo de aulas restante.', true);f.elements.remaining_lessons?.focus();return;
  }

  const btnAct=reviewBox.querySelector('#btnConfirmActivateOngoing');
  const btnBack=reviewBox.querySelector('#btnBackToFormEdit');
  if(btnAct){btnAct.disabled=true;btnAct.textContent='Ativando matrícula...';}
  if(btnBack){btnBack.disabled=true;}

  f.dataset.reviewed='1';
  f.noValidate=true;
  f.requestSubmit();
 });
}

function manualEnrollmentForm(id,defaultOrigin='new'){const s=lookup('students',id);if(!s)return;
 const teacherId=s.calendar_teacher_id||'';
 const selectedSlots=s.calendar_slot_ids||[];
 const isMinor1=Boolean(s.is_minor||s.guardian_name||s.guardian_cpf);
 const pkgs=db.packages.filter(p=>p.active&&p.kind!=='dupla');
 const missingInfo=[!s.cpf&&'CPF',!s.email&&'e-mail',!s.address&&'endereço'].filter(Boolean);
 const missingBanner=missingInfo.length?`<div class="notice" style="margin-bottom:14px"><strong>Aviso (não impeditivo):</strong> Este aluno ainda não possui ${safe(missingInfo.join(', '))} preenchido(s) na ficha cadastral. Você pode prosseguir com a matrícula normalmente e completar os dados quando desejar.</div>`:'';
 const isOngoingInit=defaultOrigin==='ongoing';
 const modalHeader=isOngoingInit
  ? `<div style="display:inline-block;padding:2px 8px;border-radius:4px;background:#e0e7ff;color:#3730a3;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:6px">Implantação — Contrato firmado fora do sistema</div><h2>Matrícula em andamento de ${safe(s.full_name)}</h2><p class="modal-intro">Cadastre o saldo e vigência de um contrato já existente para iniciar os agendamentos no sistema.</p>`
  : `<h2>Criar matrícula de ${safe(s.full_name)}</h2><p class="modal-intro">Configure o pacote, horários e contrato para um novo ciclo de aulas.</p>`;
 const idempotencyKey=crypto.randomUUID();
 showModal(`${modalHeader}${missingBanner}<form id="manualEnrollmentForm" data-student="${id}" data-idempotency-key="${idempotencyKey}" data-s1-minor="${isMinor1?'true':'false'}" data-kind="${isMinor1?'menor':'individual'}"><div class="form-grid">
 <div class="wide" style="${isOngoingInit?'display:none;':''}margin-bottom:12px;padding:12px 14px;background:var(--bg-card,#f8fafc);border:1px solid var(--border,#e2e8f0);border-radius:8px">
  <strong style="font-size:13px;display:block;margin-bottom:6px">Tipo de matrícula:</strong>
  <div style="display:flex;gap:18px;flex-wrap:wrap">
   <label class="checkrow" style="font-weight:600"><input type="radio" name="enrollment_origin" value="new" ${!isOngoingInit?'checked':''}> Nova matrícula (início a partir de hoje ou futuro)</label>
   <label class="checkrow" style="font-weight:600"><input type="radio" name="enrollment_origin" value="ongoing" ${isOngoingInit?'checked':''}> Matrícula em andamento (já iniciada antes da implantação)</label>
  </div>
  <small class="muted" style="margin-top:4px;display:block">Para alunos que já faziam aulas antes da adoção do Campanella, escolha "Matrícula em andamento" para manter o histórico e agendar apenas as aulas futuras.</small>
 </div>
 <div class="wide" id="ongoingEnrollmentSection" style="${isOngoingInit?'':'display:none;'}background:var(--bg-card,#f8fafc);border:1px solid var(--border,#cbd5e1);border-radius:8px;padding:14px;margin-bottom:12px">
  <div style="margin-bottom:10px">
   <b style="font-size:14px;display:block;color:var(--text-main,#0f172a)">Dados da implantação no Campanella</b>
   <span class="muted" style="font-size:12px">Configure a data de corte e o saldo de aulas para agendamento no calendário.</span>
  </div>
  <div class="form-grid">
   <label class="field">
    <span>Agendar aulas no sistema a partir de *</span>
    <input type="date" name="schedule_from_date" value="${safeAttr(today())}">
    <small class="muted">As aulas futuras serão geradas na agenda a partir desta data.</small>
   </label>
   <label class="field">
    <span>Saldo de aulas a agendar no sistema *</span>
    <input type="number" name="remaining_lessons" min="0" max="500" placeholder="Ex: 18">
    <small class="muted">Quantidade de aulas que o aluno ainda tem direito a cursar.</small>
   </label>
   <label class="field">
    <span>Aulas já realizadas antes da implantação</span>
    <input type="number" name="lessons_done_before" min="0" max="500" placeholder="Auto-calculado">
    <small class="muted">Diferença entre o total contratado e o saldo restante.</small>
   </label>
   <label class="field">
    <span>Origem do saldo</span>
    <select name="remaining_source">
     <option value="manual">Preenchimento manual</option>
     <option value="calendar_estimate">Estimativa pelo calendário escolar</option>
     <option value="csv_imported">Importado via planilha</option>
    </select>
   </label>
   <div class="wide" style="margin-top:4px">
    <button type="button" class="btn mini light" id="btnEstimateOngoingBalance">${ico('calendar',13)} Sugerir estimativa pelo calendário escolar</button>
    <div id="ongoingEstimateResultBox" style="display:none;margin-top:8px"></div>
   </div>
   <label class="field wide">
    <span>Se sobrarem aulas além do término do contrato</span>
    <select name="overflow_policy">
     <option value="to_reschedule" selected>Deixar em A reagendar (sem data)</option>
     <option value="schedule_after_end">Agendar após o término do contrato</option>
    </select>
   </label>
   <label class="field wide">
    <span>Observações da implantação</span>
    <input type="text" name="onboarding_note" placeholder="Ex: Migrado da planilha antiga, mantidos os horários de terça">
   </label>
   <div class="wide" style="margin-top:8px;border-top:1px dashed var(--border,#cbd5e1);padding-top:10px">
    <b style="font-size:13px;display:block;margin-bottom:6px">Informações financeiras restantes (apenas registro cadastral)</b>
    <div class="form-grid">
     <label class="field">
      <span>Parcelas restantes a cobrar (opcional)</span>
      <input type="number" name="remaining_installments" min="0" max="48" placeholder="Ex: 5">
     </label>
     <label class="field">
      <span>Próximo vencimento (opcional)</span>
      <input type="date" name="next_due_date">
     </label>
    </div>
   </div>
   <div class="wide" style="margin-top:8px;border-top:1px dashed var(--border,#cbd5e1);padding-top:10px">
    <b style="font-size:13px;display:block;margin-bottom:6px">Documento original do contrato</b>
    <label class="field wide">
     <span>Anexar PDF do contrato original assinado (opcional)</span>
     <input type="file" name="original_contract_file" accept="application/pdf">
     <small class="muted">Se você possui o PDF escaneado ou assinado digitalmente fora do sistema, anexe aqui.</small>
    </label>
   </div>
  </div>
 </div>
 <label class="field wide"><span>Modalidade da aula</span><select name="class_type" id="manualClassType"><option value="individual">Individual (1 aluno)</option><option value="dupla">Dupla (2 alunos no mesmo horário)</option></select></label>
 <div class="wide" id="manualDuoSection" style="display:none">
  <div class="form-grid" style="background:var(--bg-card,#f8fafc);border:1px solid var(--border,#e2e8f0);border-radius:8px;padding:14px;margin-bottom:12px">
   <div class="wide" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px">
    <div>
     <b style="font-size:14px;display:block">2º Integrante da Dupla</b>
     <span class="muted" style="font-size:12px">Localize um aluno já cadastrado ou registre um novo aluno.</span>
    </div>
    <div style="display:flex;gap:4px">
     <button type="button" class="btn mini" id="btnDuoModeSearch">Buscar cadastrado</button>
     <button type="button" class="btn mini light" id="btnDuoModeNew">＋ Cadastrar novo</button>
    </div>
   </div>
   <input type="hidden" name="student2_mode" id="manualDuoMode" value="search">
   <input type="hidden" name="student2_id" id="manualDuoStudent2Id" value="">

   <!-- Modo 1: Pesquisa de aluno existente -->
   <div class="wide" id="duoStudentSearchBox">
    <div id="duoSearchFieldWrapper">
     <label class="field wide">
      <span>Pesquisar por nome, CPF ou telefone</span>
      <input type="text" id="manualDuoSearchInput" placeholder="Comece a digitar para pesquisar..." autocomplete="off">
     </label>
     <div id="manualDuoSearchResults" style="display:none;background:#fff;border:1px solid var(--border,#cbd5e1);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,0.1);max-height:180px;overflow-y:auto;margin-top:4px"></div>
    </div>
    <div id="manualDuoSelectedCard" style="display:none;margin-top:4px"></div>
   </div>

   <!-- Modo 2: Cadastro de novo aluno -->
   <div class="wide" id="duoStudentNewBox" style="display:none">
    <div class="form-grid" style="background:#fff;border:1px solid var(--border,#e2e8f0);border-radius:6px;padding:12px">
     <div class="wide">
      <label class="field"><span>Nome completo do 2º aluno *</span><input type="text" name="student2_new_name" id="s2NewName" placeholder="Ex: Mariana Silva"></label>
     </div>
     <label class="field"><span>Telefone</span><input type="tel" name="student2_new_phone" id="s2NewPhone" placeholder="(00) 00000-0000 ou +DDI"></label>
     <label class="field"><span>CPF</span><input type="text" name="student2_new_cpf" id="s2NewCpf" placeholder="000.000.000-00"></label>
     <label class="field"><span>E-mail</span><input type="email" name="student2_new_email" id="s2NewEmail" placeholder="aluno2@exemplo.com"></label>
     <label class="field"><span>Data de nascimento (opcional)</span><input type="date" name="student2_new_birth_date" id="s2NewBirthDate"></label>
     <label class="field wide checkrow">
      <input type="checkbox" name="student2_new_is_minor" id="s2NewIsMinor">
      Menor de idade (com responsável legal)
     </label>
     <div class="wide" id="s2NewGuardianFields" style="display:none">
      <div class="form-grid" style="background:var(--bg-card,#f8fafc);border:1px dashed var(--border,#cbd5e1);border-radius:6px;padding:10px">
       ${existingGuardiansOptionsHTML('',s.id)}
       <label class="field wide"><span>Nome do responsável</span><input type="text" name="student2_new_guardian_name" placeholder="Nome do pai/mãe/responsável"></label>
       <label class="field"><span>CPF do responsável</span><input type="text" name="student2_new_guardian_cpf" placeholder="000.000.000-00"></label>
       <label class="field"><span>Data de nascimento do responsável</span><input type="date" name="student2_new_guardian_birth_date"></label>
       <label class="field"><span>Telefone do responsável</span><input type="tel" name="student2_new_guardian_phone" placeholder="Telefone"></label>
       <label class="field"><span>E-mail do responsável</span><input type="email" name="student2_new_guardian_email" placeholder="E-mail"></label>
       <label class="field"><span>CEP do responsável</span><input type="text" name="student2_new_guardian_cep" placeholder="00000-000"></label>
       <label class="field wide"><span>Endereço do responsável</span><input type="text" name="student2_new_guardian_address" placeholder="Rua, número, bairro, cidade"></label>
      </div>
     </div>
    </div>
   </div>

   <label class="field wide" id="manualSignerField" style="margin-top:10px"><span>Quem assina o contrato</span><select name="signer_student_index" id="manualSignerSelect"><option value="both">Ambos os contratantes / mesmo responsável legal</option><option value="1">1º signatário: ${safe(s.full_name)} (Aluno 1)</option><option value="2">1º signatário: Aluno 2</option></select></label>
   <div class="wide" id="manualDuoWarning"></div>
  </div>
 </div>
 <label class="field wide"><span>Formato do plano</span><select name="enrollment_mode" id="manualEnrollmentMode"><option value="package">Pacote cadastrado</option><option value="custom">Pacote personalizado (saldo de aulas restantes)</option><option value="recurrence">Recorrência até o fim do contrato</option></select></label>
 <label class="field"><span>Professor</span><select name="teacher_id" required><option value="">Selecione</option>${options(db.teachers.filter(t=>t.active),teacherId)}</select></label>${input('Curso','course','Inglês')}
 <label class="field wide" id="manualPackageField"><span>Pacote</span><select name="package_id" id="manualPackage"><option value="">Selecione um pacote cadastrado</option>${options(pkgs)}</select></label>
 <div class="wide" id="calPickerHost">${calendar.getFormPicker(teacherId,today(),false,selectedSlots,true,[id])}</div>
 ${input('Início','start_date',today(),'date')}${input('Data de término do contrato','end_date','','date')}${input('Aulas','lessons_count','','number')}${input('Aulas por semana','weekly_frequency','1','number')}
 ${financialSectionHTML({total:'',installments:'6',installmentAmount:'',firstDueDate:today()})}
 <label class="field"><span>Pagamento</span><select name="payment_method"><option>Boleto</option><option>PIX</option><option>Cartão</option><option>Transferência</option></select></label>
 <label class="field wide"><span>Modelo de contrato</span><select name="type_option" id="manualContractType">${contractOptions(isMinor1?'menor':'individual',null)}</select></label>
 </div><div id="contractExtraFields"></div>
 <div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Salvar dados e preparar contrato</button></div></form>`);
 const f=$('#manualEnrollmentForm');
 if(f){
  if(f.elements.lessons_count){f.elements.lessons_count.readOnly=true;f.elements.lessons_count.placeholder='Selecione um pacote acima';}
  if(f.elements.weekly_frequency){f.elements.weekly_frequency.readOnly=true;}
  if(f.elements.end_date){f.elements.end_date.readOnly=true;f.elements.end_date.placeholder='Calculado pelas aulas';}
  setupManualDuoHandlers(f,s);
  setupManualOngoingHandlers(f);
  updateWeeklyPickerIndicators(f);
 }
 renderContractExtra();
 calendar.autoPreview(f);
}

function guardianHTML(s,minor){return minor?`<h3 class="form-section">Responsável</h3><div class="form-grid">${existingGuardiansOptionsHTML(s?.id||'')}${input('Nome do responsável','guardian_name',s.guardian_name,'text',false)}${input('Data nascimento','guardian_birth_date',s.guardian_birth_date,'date',false)}${input('CPF','guardian_cpf',s.guardian_cpf,'text',false)}${input('Telefone','guardian_phone',s.guardian_phone,'text',false)}${input('E-mail','guardian_email',s.guardian_email,'email',false)}${input('CEP','guardian_cep',s.guardian_cep,'text',false)}<div class="wide">${input('Endereço','guardian_address',s.guardian_address,'text',false)}</div></div>`:'';}
const BUILTIN_FIELDS=CONTRACT_RESERVED;
function templatesView(){
 const count=db.contract_types.length;
 const active=db.contract_types.filter(t=>t.active!==false&&analyzeContractMarkers(t.body_text||'',t.kind).valid).length;
 const linked=new Set(db.packages.filter(p=>p.contract_type_id).map(p=>p.contract_type_id)).size;
 const cards=db.contract_types.map(t=>{
   const pkgs=db.packages.filter(p=>p.contract_type_id===t.id);
   const used=db.contracts.some(c=>c.contract_type_id===t.id);
   const activeModel=t.active!==false;
   const validModel=analyzeContractMarkers(t.body_text||'',t.kind).valid;
   const kindNames={individual:'Individual',menor:'Menor de idade',dupla:'Dupla'};
   return `<article class="template-card">
     <div class="template-card-top"><div class="template-file-icon" aria-hidden="true">▤</div><span class="template-status ${!validModel?'is-inactive':activeModel?'is-active':'is-inactive'}">${!validModel?'Corrigir DOCX':activeModel?'Disponível':'Inativo'}</span></div>
     <h3 class="template-card-title">${safe(t.name)}</h3>
     <p class="template-card-kind">${safe(kindNames[t.kind]||t.kind)}</p>
     <div class="template-card-facts">
       <div><span>Pacotes vinculados</span><strong>${pkgs.length?pkgs.map(p=>safe(p.name)).join(' · '):'Nenhum'}</strong></div>
       <div><span>Campos adicionais</span><strong>${t.fields?.length||0}</strong></div>
     </div>
     <div class="template-card-actions">
        <button class="table-action-btn edit" type="button" data-action="editContractType" data-id="${t.id}">${ico('edit',14)} <span>Editar</span></button>
        <details class="contract-actions-dropdown">
          <summary class="table-action-btn" aria-label="Mais ações"><span>Ações</span> ${ico('chevron',12)}</summary>
          <div class="contract-actions-popover" role="menu">
            <button class="contract-menu-item" type="button" role="menuitem" data-action="viewContractType" data-id="${t.id}">${ico('eye',14)} Visualizar DOCX</button>
            <button class="contract-menu-item" type="button" role="menuitem" data-action="toggleContractType" data-id="${t.id}">${ico('lock',14)} ${activeModel?'Desativar modelo':'Ativar modelo'}</button>
            <button class="contract-menu-item danger" type="button" role="menuitem" data-action="removeContractType" data-id="${t.id}">${ico('trash',14)} ${used?'Arquivar modelo':'Excluir modelo'}</button>
          </div>
        </details>
      </div>
   </article>`;
 }).join('');
 const action=`<div class="template-header-actions"><a class="btn light" href="./ajuda-contratos.html" target="_blank" rel="noopener noreferrer" aria-label="Abrir o tutorial de criação de contratos em nova aba">? Tutorial de contratos</a><button class="btn" data-action="editContractType" type="button">＋ Novo modelo</button></div>`;
 return `${heading('Documentos','Modelos de contratos','Organize seus modelos Word e escolha quais pacotes utilizam cada um.',action)}
   <div class="template-stats" aria-label="Resumo da biblioteca"><div><strong>${count}</strong><span>Modelos cadastrados</span></div><div><strong>${active}</strong><span>Disponíveis</span></div><div><strong>${linked}</strong><span>Com vínculo a pacotes</span></div></div>
   ${cards?`<div class="template-card-grid">${cards}</div>`:`<div class="template-empty"><div class="template-empty-icon">▤</div><h3>Nenhum modelo cadastrado</h3><p>Adicione seu primeiro documento Word para começar.</p><button class="btn" data-action="editContractType" type="button">＋ Cadastrar modelo DOCX</button><a href="./ajuda-contratos.html" target="_blank" rel="noopener noreferrer">Como preparar o documento?</a></div>`}`;
}
function viewContractType(id){const t=lookup('contract_types',id);if(!t)return;const fields=t.fields||[],pkgs=db.packages.filter(p=>p.contract_type_id===id);
 showModal(`<h2>${safe(t.name)}</h2><p class="modal-intro">Tipo: ${safe(t.kind)} · ${t.active?'Ativo':'Inativo'} · ${pkgs.length?pkgs.map(p=>safe(p.name)).join(', '):'Sem pacote vinculado'}</p><h3 class="form-section">Prévia do modelo</h3><iframe class="doc-frame" sandbox title="Prévia do DOCX" srcdoc="${safe(docFrame(t.template_html||safe(t.body_text||'').replace(/\n/g,'<br>')))}"></iframe><h3 class="form-section">Campos adicionais</h3><div class="info-pair">${fields.length?fields.map(x=>`<div><b>${safe(x.label)}</b><div class="muted">${x.who==='admin'?'Preenchimento pela escola':'Preenchimento pelo contratante'}</div></div>`).join(''):'<span class="muted">Nenhum campo adicional.</span>'}</div><div class="form-footer"><button class="btn ghost" data-action="close">Fechar</button><button class="btn" data-action="editContractType" data-id="${id}">Editar modelo</button></div>`);
}
function typeForm(id){
 const t=lookup('contract_types',id)||{},linked=db.packages.filter(p=>p.contract_type_id===id).map(p=>p.id);
 const pkgs=db.packages.map(p=>`<label class="template-package-option"><input type="checkbox" name="linked_package" value="${p.id}" ${linked.includes(p.id)?'checked':''}><span><b>${safe(p.name)}</b><small>${safe(p.kind)}</small></span></label>`).join('');
 showModal(`<div class="template-edit-modal"><div class="template-edit-head"><div class="eyebrow">Biblioteca de documentos</div><h2>${id?'Editar modelo':'Novo modelo DOCX'}</h2><a href="./ajuda-contratos.html" target="_blank" rel="noopener noreferrer" class="template-guide-inline">? Como preparar o Word <span aria-hidden="true">↗</span></a></div>
 <form id="typeForm" data-id="${id||''}">
  <section class="template-edit-section"><h3>Informações do modelo</h3><div class="form-grid">${input('Nome do contrato','name',t.name)}<label class="field"><span>Modalidade</span><select name="kind" id="typeKind">${[['individual','Individual'],['menor','Menor de idade'],['dupla','Dupla']].map(([key,label])=>`<option value="${key}" ${t.kind===key?'selected':''}>${label}</option>`).join('')}</select></label><label class="field wide"><span>${id?'Substituir arquivo DOCX (opcional)':'Arquivo DOCX'}</span><input type="file" name="docx_file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" ${id?'':'required'}></label></div><div id="docxValidation" class="docx-report" aria-live="polite"><p class="muted small">Selecione um DOCX para verificar campos obrigatórios e responsáveis antes de salvar.</p></div></section>
  <section class="template-edit-section"><div class="template-section-title"><h3>Vincular a pacotes</h3><span class="template-optional">Opcional</span></div>${pkgs?`<div class="template-package-grid">${pkgs}</div>`:`<p class="template-no-package">Não há pacotes cadastrados.</p>`}</section>
  <section class="template-edit-section template-availability"><label class="checkrow"><input type="checkbox" name="active" ${t.active!==false?'checked':''}> <span>Disponível para novas matrículas</span></label></section>
  <div class="form-footer template-form-footer"><button class="btn ghost" type="button" data-action="close">Cancelar</button><button class="btn" type="submit">${id?'Salvar alterações':'Cadastrar modelo'}</button></div>
 </form></div>`);
 const current=$('#docxValidation');
 if(current&&id){const report=analyzeContractMarkers(t.body_text||'',t.kind);renderDocxReport(report,true);}
}
const DOCX_MARKER=CONTRACT_MARKER;
let docxValidationCache=new WeakMap();
function renderDocxReport(report,existing=false){const el=$('#docxValidation');if(!el)return;
 if(!report){el.innerHTML='<p class="muted small">Selecione um arquivo DOCX para analisar.</p>';return;}
 const ok=report.valid;const sigBadge=`${report.sigFound??2}/${report.requiredCount||2} assinaturas obrigatórias`;const baseBadge=report.baseFound?` · ${report.baseFound} campo(s) base identificado(s)`:'';el.innerHTML=`<div class="docx-report-heading ${ok?'is-ok':'is-error'}"><b>${ok?'✓ Modelo validado':`⚠ ${report.issues.length} ajuste(s) necessário(s)`}</b><span>${sigBadge}${baseBadge}</span></div>${existing&&!ok?'<p class="small">Este modelo antigo precisa ser corrigido e ter o DOCX substituído antes de ser usado em uma nova matrícula.</p>':''}${report.issues.length?`<ul>${report.issues.map(x=>`<li>${safe(x.message)}</li>`).join('')}</ul>`:`<p class="small">Campos base, papéis e assinaturas corretos. Campos adicionais identificados: ${report.customFields.length}.</p>`}`;
}
function safeDocxHTML(markup){const doc=new DOMParser().parseFromString(markup,'text/html');const tags=new Set(['P','DIV','SPAN','H1','H2','H3','H4','B','STRONG','I','EM','U','BR','UL','OL','LI','TABLE','TBODY','THEAD','TR','TD','TH','BLOCKQUOTE']);for(const el of [...doc.body.querySelectorAll('*')]){if(!tags.has(el.tagName)){el.replaceWith(...el.childNodes);continue;}for(const attr of [...el.attributes])el.removeAttribute(attr.name);}
 const blockTags='p,li,td,th,h1,h2,h3,h4,blockquote';for(const el of doc.body.querySelectorAll(blockTags)){
  const walker=doc.createTreeWalker(el,NodeFilter.SHOW_TEXT),nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
  const joined=nodes.map(n=>n.nodeValue).join(''),matches=[...joined.matchAll(new RegExp(DOCX_MARKER.source,'g'))];
  for(const m of matches.reverse()){const pos=m.index,end=pos+m[0].length;let offset=0,first=null,last=null,fo=0,lo=0;for(const node of nodes){const finish=offset+node.nodeValue.length;if(!first&&finish>pos){first=node;fo=pos-offset;}if(first&&finish>=end){last=node;lo=end-offset;break;}offset=finish;}
   if(!first||!last)continue;const replacement='{{'+(m[1]==='assinatura'?'assinatura_'+m[2]:m[1])+'}}';if(first===last){first.nodeValue=first.nodeValue.slice(0,fo)+replacement+first.nodeValue.slice(lo);}else{const after=last.nodeValue.slice(lo);let busy=false;for(const node of nodes){if(node===first){node.nodeValue=node.nodeValue.slice(0,fo)+replacement;busy=true;continue;}if(node===last){node.nodeValue=after;break;}if(busy)node.nodeValue='';}}
  }
 }
 return doc.body.innerHTML;
}
async function importDocx(file){
 if(docxValidationCache.has(file))return docxValidationCache.get(file);
 if(!window.mammoth)throw new Error('Leitor DOCX indisponível. Confira a conexão.');
 if(file.size>2000000||!file.name.toLowerCase().endsWith('.docx'))throw new Error('Envie um DOCX de até 2 MB.');
 const buffer=await file.arrayBuffer(),raw=await window.mammoth.extractRawText({arrayBuffer:buffer});
 if(raw.value.length<20||raw.value.length>24000)throw new Error('O texto do contrato deve ter de 20 a 24.000 caracteres.');
 const report=analyzeContractMarkers(raw.value,$('#typeKind')?.value||'individual');
 if(!report.valid){const r={report,body_text:raw.value,template_html:'',fields:[]};docxValidationCache.set(file,r);return r;}
 const result=await window.mammoth.convertToHtml({arrayBuffer:buffer},{convertImage:window.mammoth.images.imgElement(async()=>({src:''}))});
 const html=safeDocxHTML(result.value);
 if(html.length>100000)throw new Error('DOCX convertido muito grande.');
 const converted=validateConvertedTemplate(html,$('#typeKind')?.value||'individual');
 if(!converted.valid){report.valid=false;for(const issue of converted.issues)report.issues.push({code:'conversion',message:`Marcador não convertido: ${issue}. Reescreva o marcador sem separar os sinais no Word.`});}
 const parsed={body_text:raw.value.slice(0,23999),template_html:html,fields:report.customFields,report};
 docxValidationCache.set(file,parsed);return parsed;
}

function computeContractExtraDefault(f,key){
 if(!f)return '';
 const i=f.id==='contractForm'?db.interviews.find(x=>x.lead_id===f.dataset.lead):null;
 const previous=f.id==='renewForm'?(lookup('contracts',f.dataset.original)?.terms?.custom_fields||{}):{};
 const dateCustomKeys=new Set(['data_inicio_contrato','data_fim_contrato','segunda_data','primeiro_vencimento','vencimento_demais_parcelas']);
 const hasCustomFirst=f.elements.has_custom_first_installment?!!f.elements.has_custom_first_installment.checked:!!i?.has_custom_first_installment;
 if(key==='primeira_parcela'){
  const firstAmt=(hasCustomFirst&&f.elements.first_installment_amount?.value)?f.elements.first_installment_amount.value:(f.elements.installment_amount?.value||(hasCustomFirst?i?.first_installment_amount:null)||i?.installment_amount||'');
  return firstAmt!==''?money(firstAmt):'';
 }
 if(key==='segunda_data'){
  const firstDue=f.elements.first_due_date?.value||i?.first_due_date||f.elements.start_date?.value||i?.start_date||'';
  const sd=(hasCustomFirst&&f.elements.second_due_date?.value)?f.elements.second_due_date.value:(firstDue?plusMonth(firstDue):(i?.second_due_date||''));
  return sd?dateBR(sd):'';
 }
 if(key==='quantidade_horas'){
  return f.elements.lessons_count?.value||i?.lessons_count||previous[key]||'';
 }
 if(key==='data_inicio_contrato'){
  const st=f.elements.start_date?.value||i?.start_date||'';
  return st?dateBR(st):'';
 }
 if(key==='data_fim_contrato'){
  const ed=f.elements.end_date?.value||i?.end_date||'';
  return ed?dateBR(ed):'';
 }
 if(key==='primeiro_vencimento'||key==='vencimento_primeira_parcela'){
  const fd=f.elements.first_due_date?.value||i?.first_due_date||'';
  return fd?dateBR(fd):'';
 }
 if(key==='vencimento_demais_parcelas'){
  const firstDue=f.elements.first_due_date?.value||i?.first_due_date||'';
  const sd=(hasCustomFirst&&f.elements.second_due_date?.value)?f.elements.second_due_date.value:(firstDue?plusMonth(firstDue):(i?.second_due_date||''));
  return sd?dateBR(sd):'';
 }
 if(f.id==='renewForm'&&dateCustomKeys.has(key))return '';
 return previous[key]||'';
}
function syncContractExtraFields(f){
 const form=f||$('#contractForm')||$('#renewForm')||$('#manualEnrollmentForm');
 if(!form)return;
 const autoKeys=['primeira_parcela','segunda_data','quantidade_horas','data_inicio_contrato','data_fim_contrato','primeiro_vencimento','vencimento_primeira_parcela','vencimento_demais_parcelas'];
 for(const key of autoKeys){
  const inp=form.elements['extra_'+key];
  if(inp&&inp.dataset.manuallyEdited!=='1'){
   const nextVal=computeContractExtraDefault(form,key);
   if(nextVal!==undefined)inp.value=nextVal;
  }
 }
}
function renderContractExtra(){
 const f=$('#contractForm')||$('#renewForm')||$('#manualEnrollmentForm');if(!f)return;
 const isOngoing=f.id==='manualEnrollmentForm'&&(f.querySelector('input[name="enrollment_origin"]:checked')?.value==='ongoing'||f.elements.enrollment_origin?.value==='ongoing');
 if(isOngoing){$('#contractExtraFields').innerHTML='';return;}
 const value=f.elements.type_option?.value||'';
 if(value==='preexisting'){
  $('#contractExtraFields').innerHTML='<div class="notice" style="margin-top:14px"><p><strong>Contrato preexistente:</strong> O aluno já possui contrato anterior ou físico firmado com a escola. A matrícula será ativada imediatamente e as aulas agendadas sem necessidade de modelo DOCX ou assinatura eletrônica.</p></div>';
  return;
 }
 const kind=f.dataset.kind||(f.elements.class_type?.value==='dupla'||f.elements.enrollment_modality?.value==='dupla'?'dupla':'individual');
 if(!hasValidContractModels(kind)){
  $('#contractExtraFields').innerHTML='<div class="notice" style="margin-top:14px"><p><strong>Nenhum modelo de contrato cadastrado para esta modalidade.</strong> Cadastre um modelo de contrato em Serviços e contratos &gt; Modelos de contratos (ou selecione <b>Contrato preexistente</b>).</p></div>';
  return;
 }
 const id=value.startsWith('custom:')?value.slice(7):null,ct=lookup('contract_types',id);
 const manual=['renewForm','manualEnrollmentForm'].includes(f.id);
 const fields=ct?.fields?.filter(x=>manual||x.who==='admin')||[];
 $('#contractExtraFields').innerHTML=fields.length?`<h3 class="form-section">Campos deste modelo</h3><div class="form-grid">${fields.map(x=>input(x.label,'extra_'+x.key,computeContractExtraDefault(f,x.key),'text',false)).join('')}</div>`:'';
}
function snapshotFromForm(f,kind,terms){
 const selected=f.elements.type_option.value;
 const school=currentSchool();
 const pkg=lookup('packages',terms?.package_id);
 const enrichedTerms={
  ...terms,
  school_name:school.name||'',
  school_cnpj:school.cnpj||'',
  school_address:school.address||'',
  school_phone:school.contact_phone||'',
  school_email:school.contact_email||'',
  package_duration:pkg?formatPackageDuration(pkg):(terms.package_duration||'')
 };
 if(selected==='preexisting'){
  const config=db.school_settings[0]||{},k=f.dataset.kind||kind||'individual',preexistingHtml='<div class="preexisting-contract-doc"><h2>Contrato Preexistente</h2><p>Matrícula cadastrada no Campanella com base em contrato físico ou externo preexistente firmado diretamente com a escola.</p></div>';
  return {kind:k,contract_type_id:null,template_html:preexistingHtml,template_version:'preexisting',owner_name:config.owner_name||'',owner_signature_png:null,terms:{...enrichedTerms,template_rules_version:'v5.2',is_preexisting_contract:true,custom_fields:{},custom_field_schema:[],template_storage_path:null}};
 }
 if(!selected.startsWith('custom:'))throw new Error('Selecione um modelo DOCX cadastrado e validado ou Contrato preexistente.');
 const ct=lookup('contract_types',selected.slice(7));if(!ct)throw new Error('Modelo DOCX não encontrado.');
 const validation=analyzeContractMarkers(ct.body_text||'',ct.kind);
 if(!validation.valid)throw new Error('O modelo DOCX possui campos base inválidos ou ausentes. Vá em Modelos de contratos, substitua o Word e confira a validação: '+validation.issues[0].message);
 const isFormDuo=f.dataset.kind==='dupla'||kind==='dupla';
 const k=isFormDuo?'dupla':(ct?.kind||selected.replace('base:',''));
 const fields=ct?.fields||[];
 const custom_fields={};
 for(const spec of fields.filter(x=>['renewForm','manualEnrollmentForm'].includes(f.id)||x.who==='admin')){
  let value=f.elements['extra_'+spec.key]?.value?.trim()||'';
  if(!value){
   if(spec.key==='primeira_parcela')value=money(enrichedTerms.first_installment_amount??enrichedTerms.installment_amount??0);
   else if(spec.key==='segunda_data')value=dateBR(enrichedTerms.second_due_date||plusMonth(enrichedTerms.first_due_date||today()));
   else if(spec.key==='quantidade_horas')value=String(enrichedTerms.lessons_count||'');
   else if(spec.key==='data_inicio_contrato')value=dateBR(enrichedTerms.start_date||today());
  }
  if(spec.key==='primeira_parcela'&&value&&!/^R\$/i.test(value)&&/^[\d.,]+$/.test(value)){
   const num=Number(value.replace(/\./g,'').replace(',','.'));
   if(Number.isFinite(num))value=money(num);
  }
  if(!value)throw new Error('Preencha '+spec.label);
  custom_fields[spec.key]=value;
 }
 const config=db.school_settings[0]||{};
 return {kind:k,contract_type_id:ct.id,template_html:ct.template_html,template_version:'custom-'+ct.id+'-'+ct.updated_at,owner_name:config.owner_name||'',owner_signature_png:EXTERNAL_SIGNATURE_ENABLED?(config.owner_signature_png||null):null,terms:{...enrichedTerms,template_rules_version:'v5.2',custom_fields,custom_field_schema:fields,template_storage_path:ct.template_storage_path||null}};
}
function signatureImage(data,alt){return typeof data==='string'&&/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(data)?`<img src="${data}" alt="${alt}" class="doc-signature-image">`:'';}
function renderContract(c,student,{unsigned=false}={}){
 const hasMarkers=String(c.template_html||'').includes('{{assinatura_contratado}}')||String(c.template_html||'').includes('{{assinatura_contratante}}');
 let body=contractHTML(c,student);
 const owner=unsigned?'':signatureImage(c.owner_signature_png,'Assinatura da escola');
 const who=unsigned?'':signatureImage(c.signature_png,'Assinatura do contratante');
 body=body.replaceAll('{{assinatura_contratado}}',unsigned?'<span>_______________________________________<br>Assinatura da contratada</span>':owner||'<span>Assinatura da escola pendente</span>').replaceAll('{{assinatura_contratante}}',unsigned?'<span>_______________________________________<br>Assinatura do contratante</span>':who||'<span class="signature-pending">Assinatura do aluno após confirmação</span>');
 if(!hasMarkers)body+=`<section class="owner-signature" style="margin-top:25px">${unsigned?'_______________________________________<br>':''}${owner}<b>CONTRATADA: ${safe(c.owner_name||'Escola')}</b></section>`;
 return body;
}
function downloadHTML(content,filename){const a=document.createElement('a'),url=URL.createObjectURL(new Blob([docFrame(content)],{type:'text/html;charset=utf-8'}));a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}

async function save(table,payload,id){if(!ui.schoolId)throw new Error('Selecione uma escola.');const record=id?payload:{...payload,school_id:ui.schoolId};let q=id?sb.from(table).update(record).eq('id',id).eq('school_id',ui.schoolId).select():sb.from(table).insert(record).select();const {data,error}=await q;if(error)throw error;if(!data?.length)throw new Error('Operação não autorizada ou não concluída.');return data[0];}
async function saveInterview(payload,id){
 const cleanPayload={...payload};
 if(!cleanPayload.notes&&cleanPayload.pedagogical_notes)cleanPayload.notes=cleanPayload.pedagogical_notes;
 delete cleanPayload.pedagogical_notes;
 if(!Array.isArray(cleanPayload.lesson_schedule))cleanPayload.lesson_schedule=[];
 if(!Array.isArray(cleanPayload.weekly_days)||!cleanPayload.weekly_days.length){
  cleanPayload.weekly_days=cleanPayload.lesson_schedule.map(x=>Number(x.day)).filter(n=>Number.isInteger(n));
 }
 if(!cleanPayload.lesson_time){
  const slotIds=Array.isArray(cleanPayload.calendar_slot_ids)?cleanPayload.calendar_slot_ids:[];
  const allSlots=calendar.data?.()?.slots||[];
  const firstSlot=slotIds.map(sid=>allSlots.find(s=>s.id===sid)).find(Boolean);
  const rawTime=cleanPayload.lesson_schedule[0]?.time||firstSlot?.time||'09:00';
  cleanPayload.lesson_time=String(rawTime).slice(0,5)||'09:00';
 }
 if(!cleanPayload.start_date)cleanPayload.start_date=today();
 if(!cleanPayload.end_date||cleanPayload.end_date<cleanPayload.start_date)cleanPayload.end_date=cleanPayload.start_date;
 if(cleanPayload.total_amount!=null&&!cleanPayload.total_extenso){
  cleanPayload.total_extenso=amountWords(Number(cleanPayload.total_amount)||0);
 }
 try{
  return await save('interviews',cleanPayload,id);
 }catch(err){
  const msg=String(err?.message||'')+String(err?.details||'');
  if(msg.includes('column')||err?.code==='PGRST204'||err?.code==='42703'){
   const copy={...cleanPayload};
   delete copy.guardian_name;
   delete copy.second_due_date;
   delete copy.has_custom_first_installment;
   delete copy.demais_parcelas;
   delete copy.discount_amount;
   delete copy.discount_until;
   delete copy.discount_reason;
   delete copy.enrollment_mode;
   delete copy.pedagogical_notes;
   delete copy.preferred_schedule;
   try{
    return await save('interviews',copy,id);
   }catch(err2){
    const msg2=String(err2?.message||'')+String(err2?.details||'');
    if((msg2.includes('fk_interviews_interviewer_teacher')||msg2.includes('violates foreign key constraint')||err2?.code==='23503') && copy.teacher_id){
     copy.interviewer_teacher_id=copy.teacher_id;
     return await save('interviews',copy,id);
    }
    throw err2;
   }
  }
  if((msg.includes('fk_interviews_interviewer_teacher')||msg.includes('violates foreign key constraint')||err?.code==='23503') && cleanPayload.teacher_id){
   const copy={...cleanPayload};
   copy.interviewer_teacher_id=copy.teacher_id;
   return await save('interviews',copy,id);
  }
  throw err;
 }
}
function financialFields(f,lessonCount,expectedFrequency){
 const calHost=f.querySelector('.cal-enrollment:not([data-no-slots])');
 let schedule=[];
 if(calHost){
  const checkedIds=[...calHost.querySelectorAll('input[name="cal_slot"]:checked')].map(c=>c.value);
  const allSlots=calendar.data?.()?.slots||[];
  const chosenSlots=checkedIds.map(id=>allSlots.find(s=>s.id===id)).filter(Boolean);
  schedule=chosenSlots.map(s=>({day:s.weekday,time:String(s.time||'').slice(0,5),duration_minutes:s.duration,slot_id:s.id}));
 }else{
  schedule=readSchedule(f,expectedFrequency);
 }
 const isOngoing=f.elements.enrollment_origin?.value==='ongoing';
 const start=f.elements.start_date.value,end=f.elements.end_date.value;
 if(!start||!end||end<start)throw new Error('Informe uma data final válida, igual ou posterior ao início.');
 let total=Number(f.elements.total_amount?.value||0),n=Number(f.elements.installments?.value||1);
 if(!isOngoing){
  if(!Number.isFinite(total)||total<0||!Number.isInteger(n)||n<1||n>48)throw new Error('Confira valor total e número de parcelas.');
 }else{
  if(!Number.isFinite(total)||total<0)total=0;
  if(!Number.isInteger(n)||n<1||n>48)n=1;
 }
 const hasCustom=!!f.elements.has_custom_first_installment?.checked;
 let firstAmount,partAmount,firstDue,secondDue;
 firstDue=f.elements.first_due_date?.value||(isOngoing?null:today());
 if(hasCustom && n > 1){
  firstAmount=Number(f.elements.first_installment_amount?.value);
  partAmount=Number(f.elements.installment_amount?.value);
  if(!isOngoing){
   if(!Number.isFinite(firstAmount)||firstAmount<0)throw new Error('Informe o valor da primeira parcela.');
   if(!Number.isFinite(partAmount)||partAmount<0)throw new Error('Informe o valor das demais parcelas.');
  }
  secondDue=f.elements.second_due_date?.value||(firstDue?plusMonth(firstDue):'');
 }else{
  const enteredInst=Number(f.elements.installment_amount?.value);
  partAmount=(Number.isFinite(enteredInst)&&enteredInst>=0)?Math.round(enteredInst*100)/100:Math.round(total/n*100)/100;
  const cents=Math.round(total*100),firstCents=cents-Math.round(partAmount*100)*(n-1);
  firstAmount=firstCents>=0?(firstCents/100):partAmount;
  secondDue=firstDue?plusMonth(firstDue):'';
 }
 const hasDiscount=!!f.elements.has_special_discount?.checked;
 const discountAmount=hasDiscount?(f.elements.discount_amount?.value?.trim()||null):null;
 const discountUntil=hasDiscount?(f.elements.discount_until?.value||null):null;
 const discountReason=hasDiscount?(f.elements.discount_reason?.value?.trim()||null):null;
 return {
  lesson_schedule:schedule,
  weekly_days:schedule.map(x=>x.day),
  lesson_time:schedule[0]?.time||null,
  start_date:start,
  end_date:end,
  total_amount:total,
  total_extenso:amountWords(total),
  installments:n,
  installment_amount:partAmount,
  first_installment_amount:firstAmount,
  first_due_date:firstDue,
  second_due_date:secondDue,
  has_custom_first_installment:hasCustom,
  demais_parcelas:n>1?n-1:0,
  discount_amount:discountAmount,
  discount_until:discountUntil,
  discount_reason:discountReason,
  payment_method:f.elements.payment_method?.value||'Outro'
 };
}
function buildTerms(i,p){
 const mode=i.enrollment_mode||(p?'package':'custom');
 const count=i.lessons_count??p?.lessons_count,freq=i.weekly_frequency??p?.weekly_frequency;
 const n=Number(i.installments||1);
 const firstDue=i.first_due_date||today();
 const secondDue=i.second_due_date||(firstDue?plusMonth(firstDue):'');
 const firstAmt=i.first_installment_amount!=null?Number(i.first_installment_amount):Number(i.installment_amount||0);
 return {
  enrollment_mode:mode,
  package_id:mode==='package'?(p?.id||null):null,
  package_name:mode==='recurrence'?'Recorrência até o fim':(p?.name||'Personalizado'),
  package_duration:p?formatPackageDuration(p):'',
  course:i.course||'Inglês',
  teacher_id:i.teacher_id,
  teacher_name:lookup('teachers',i.teacher_id)?.name||'',
  lessons_count:count,
  weekly_frequency:freq,
  weekly_days:i.weekly_days,
  lesson_time:i.lesson_time,
  lesson_schedule:normalSchedule(i.lesson_schedule,i.weekly_days,i.lesson_time),
  start_date:i.start_date,
  end_date:i.end_date,
  total_amount:i.total_amount,
  total_extenso:i.total_extenso,
  installments:n,
  installment_amount:i.installment_amount,
  first_installment_amount:firstAmt,
  first_due_date:firstDue,
  second_due_date:secondDue,
  has_custom_first_installment:i.has_custom_first_installment!=null?!!i.has_custom_first_installment:(n>1&&Math.abs(firstAmt-Number(i.installment_amount||0))>0.009),
  demais_parcelas:n>1?n-1:0,
  discount_amount:i.discount_amount||null,
  discount_until:i.discount_until||null,
  discount_reason:i.discount_reason||null,
  payment_method:i.payment_method
 };
}
function updateInstallment(f,edited='total_amount'){
 if(!f?.elements.total_amount||!f.elements.installments||!f.elements.installment_amount)return;
 const n=Number(f.elements.installments.value);if(!Number.isInteger(n)||n<1||n>48)return;
 const hasCustom=!!f.elements.has_custom_first_installment?.checked;
 const isRecurrence=f.elements.enrollment_mode?.value==='recurrence';
 if(hasCustom && n > 1){
  const firstInput=f.elements.first_installment_amount;
  const regularInput=f.elements.installment_amount;
  const totalInput=f.elements.total_amount;
  if(edited==='installment_amount'||(isRecurrence&&edited==='installments'&&Number(regularInput?.value)>0)){
   const regular=Number(regularInput.value);
   let first=Number(firstInput?.value||regular||0);
   if(Number.isFinite(regular) && regular>=0){
    const computedTotal=(first + regular * (n - 1)).toFixed(2);
    totalInput.value=computedTotal;
   }
  }else if(['first_installment_amount','total_amount','installments'].includes(edited)){
   const total=Number(totalInput.value);
   let first=Number(firstInput?.value);
   if(!Number.isFinite(first) || first<0 || (edited==='total_amount' && !firstInput?.value)){
    first=Math.round(total/n*100)/100;
    if(firstInput)firstInput.value=first.toFixed(2);
   }
   const remainingTotal=Math.max(0, total - first);
   const remainingParts=n - 1;
   const regular=(Math.round(remainingTotal / remainingParts * 100) / 100).toFixed(2);
   regularInput.value=regular;
  }
 }else{
  const curInst=Number(f.elements.installment_amount.value);
  if(edited==='installment_amount'||(isRecurrence&&edited==='installments'&&Number.isFinite(curInst)&&curInst>0)){
   const p=curInst;if(!Number.isFinite(p)||p<0)return;
   f.elements.total_amount.value=(Math.round(p*100)*n/100).toFixed(2);
  }else{
   const total=Number(f.elements.total_amount.value);if(!Number.isFinite(total)||total<0)return;
   f.elements.installment_amount.value=(Math.round(total/n*100)/100).toFixed(2);
  }
  if(f.elements.first_installment_amount)f.elements.first_installment_amount.value='';
 }
 if(f.elements.total_extenso)f.elements.total_extenso.value=amountWords(Number(f.elements.total_amount.value));
 const isOngoing=f.querySelector('input[name="enrollment_origin"]:checked')?.value==='ongoing'||f.elements.enrollment_origin?.value==='ongoing';
 if(!isOngoing&&isRecurrence&&edited==='installments'&&f.elements.end_date&&!f.elements.end_date.value&&f.elements.end_date.dataset.recurrenceManual!=='1'){
  const startVal=f.elements.start_date?.value||f.elements.cal_start_date?.value||today();
  if(startVal&&/^\d{4}-\d{2}-\d{2}$/.test(startVal)){
   f.elements.end_date.value=plusMonth(startVal,n);
   if(f.id==='externalInterviewForm')externalPreview().catch(errors);
   else calendar.autoPreview(f);
  }
 }
 syncContractExtraFields(f);
}

function closeEnrollmentModal(id){
 const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');
 const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
 const studentLabel=c.kind==='dupla'?`${s?.full_name||'Aluno 1'} & ${s2?.full_name||'Aluno 2'}`:(s?.full_name||'Aluno');
 const enr=enrollmentForContract(c);
 const existingReason=enr?.closure_reason||c.closure_reason||c.terms?.cancellation_reason||'';
 const todayIso=today();
 showModal(`<div class="eyebrow">Gestão de matrículas</div><h2>Encerrar matrícula · ${safe(studentLabel)}</h2><p class="modal-intro">Escolha o tipo de encerramento e informe o último dia de aula. Em cancelamento com data futura, o sistema agenda o encerramento e libera o horário automaticamente quando a data passar. O histórico de aulas já realizadas é sempre preservado.</p><form id="closeEnrollmentForm" data-id="${safe(c.id)}"><div class="form-grid">
 <label class="field wide"><span>Tipo de encerramento</span><select name="closure_type" id="closeEnrollmentType"><option value="cancelled">Cancelamento</option><option value="term_end">Término do contrato (encerramento natural)</option></select></label>
 ${input('Último dia de aula','closed_date',todayIso,'date')}
 <div class="wide">${input('Motivo / observação (opcional)','reason',existingReason,'text',false)}</div>
 </div><div class="notice" id="closeEnrollmentHint" style="margin-top:12px"></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Voltar</button><button class="btn danger" type="submit" id="closeEnrollmentSubmit">Confirmar encerramento</button></div></form>`);
 const typeSel=document.getElementById('closeEnrollmentType');
 const dateInp=document.querySelector('#closeEnrollmentForm input[name="closed_date"]');
 const hintEl=document.getElementById('closeEnrollmentHint');
 const btnEl=document.getElementById('closeEnrollmentSubmit');
 const updateCloseHint=()=>{
  const t=typeSel?.value||'cancelled';
  if(dateInp){
   if(t==='term_end'){
    dateInp.max=todayIso;
    if(dateInp.value&&dateInp.value>todayIso)dateInp.value=todayIso;
   }else{
    dateInp.removeAttribute('max');
   }
  }
  const dt=dateInp?.value||todayIso;
  if(t==='term_end'){
   if(hintEl)hintEl.textContent='A matrícula será encerrada por término na data informada. O horário semanal do aluno será mantido (para eventuais aulas a recuperar).';
   if(btnEl)btnEl.textContent='Confirmar encerramento por término';
  }else if(dt>todayIso){
   if(hintEl)hintEl.textContent=`Cancelamento agendado para ${dateBR(dt)}: a matrícula e o horário do aluno continuam ativos até essa data. As aulas após ${dateBR(dt)} serão canceladas agora e, quando a data passar, a matrícula virará Cancelada e o horário será liberado automaticamente.`;
   if(btnEl)btnEl.textContent='Agendar cancelamento';
  }else{
   if(hintEl)hintEl.textContent=`Cancelamento imediato: a matrícula será cancelada agora, as aulas após ${dateBR(dt)} serão canceladas e o horário semanal do aluno será liberado.`;
   if(btnEl)btnEl.textContent='Confirmar cancelamento';
  }
 };
 typeSel?.addEventListener('change',updateCloseHint);
 dateInp?.addEventListener('input',updateCloseHint);
 dateInp?.addEventListener('change',updateCloseHint);
 updateCloseHint();
}

function manageScheduledCancellationModal(id){
 const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');
 const enr=enrollmentForContract(c);
 const schedDate=scheduledCancellationDate(c);
 if(!schedDate)throw new Error('Esta matrícula não possui cancelamento agendado ativo.');
 const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
 const studentLabel=c.kind==='dupla'?`${s?.full_name||'Aluno 1'} & ${s2?.full_name||'Aluno 2'}`:(s?.full_name||'Aluno');
 const minFuture=addDays(today(),1);
 const targetId=enr?.id||c.enrollment_id||c.id;
 showModal(`<div class="eyebrow">Cancelamento agendado</div><h2>Alterar ou desfazer cancelamento · ${safe(studentLabel)}</h2><p class="modal-intro">O cancelamento desta matrícula está agendado com último dia de aula em <strong>${dateBR(schedDate)}</strong>. Você pode alterar a data futura ou desfazer o cancelamento agendado.</p><form id="updateScheduledCancellationForm" data-enrollment="${safe(targetId)}" data-contract="${safe(c.id)}"><div class="form-grid">
 <label class="field wide"><span>Nova data (último dia de aula)</span><input name="new_date" type="date" min="${safe(minFuture)}" value="${safe(schedDate)}" required></label>
 </div><div class="notice" style="margin-top:12px">Se você adiar a data ou desfazer o cancelamento agendado, as aulas canceladas por ele serão restauradas nos horários originais (ou enviadas para <b>A reagendar</b> caso o horário já tenha sido ocupado). Para encerrar hoje ou em data passada, use <b>Encerrar matrícula</b>.</div><div class="form-footer" style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between"><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn ghost" data-action="close">Voltar</button><button type="button" class="btn light" data-action="undoScheduledCancellation" data-id="${safe(targetId)}">Desfazer cancelamento agendado</button></div><button class="btn" type="submit">Salvar nova data</button></div></form>`);
}

function contractAddendumModal(id){
 const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');
 const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
 const studentLabel=c.kind==='dupla'?`${s?.full_name||'Aluno 1'} & ${s2?.full_name||'Aluno 2'}`:(s?.full_name||'Aluno');
 const t=c.terms||{};
 showModal(`<div class="eyebrow">Alteração contratual</div><h2>Registrar aditivo · ${safe(studentLabel)}</h2><p class="modal-intro">Atualize valores, parcelas, desconto, vigência ou saldo de aulas sem precisar encerrar o contrato em vigor. A alteração ficará registrada no histórico de aditivos do contrato.</p><form id="contractAddendumForm" data-id="${safe(c.id)}"><input type="hidden" name="enrollment_mode" value="${safe(t.enrollment_mode||'package')}"><div class="form-grid">
 ${input('Valor total atualizado (R$)','total_amount',t.total_amount??'','number')}
 ${input('Número de parcelas','installments',t.installments??1,'number')}
 ${input('Valor mensal / da parcela (R$)','installment_amount',t.installment_amount??'','number')}
 ${input('Nova data de término','end_date',t.end_date||today(),'date')}
 ${input('Quantidade total de aulas','lessons_count',t.lessons_count??'','number')}
 ${input('Desconto concedido (R$ ou %)','discount_amount',t.discount_amount||'','text',false)}
 ${input('Desconto válido até','discount_until',t.discount_until||'','date',false)}
 <div class="wide">${input('Motivo / descrição do aditivo *','reason','','text',true)}</div>
 </div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Salvar aditivo contratual</button></div></form>`);
 const f=$('#contractAddendumForm');
 if(f&&!t.has_custom_first_installment&&Number(t.installment_amount)>0&&Number(t.installments)>0){
  updateInstallment(f,'installment_amount');
 }
}

function exportStudentsCSV(){
 if(!db.students.length)return toast('Nenhum aluno cadastrado para exportar.',true);
 const headers=['aluno_id','nome_completo','cpf','email','telefone','data_nascimento','cep','endereco','menor_de_idade','responsavel_nome','responsavel_cpf','responsavel_telefone','responsavel_email','responsavel_data_nascimento','responsavel_cep','responsavel_endereco','situacao','professor_atual','pacote_atual','inicio_contrato','fim_contrato'];
 const esc=v=>{const s=String(v??'').replace(/\r?\n/g,' ').trim();return /[;",]/.test(s)?`"${s.replace(/"/g,'""')}"`:s;};
 const rows=db.students.map(s=>{
  const c=db.contracts.filter(x=>(x.student_id===s.id||x.student2_id===s.id)&&['signed','pre_enrolled','ready_manual'].includes(x.status)).sort((a,b)=>b.created_at.localeCompare(a.created_at))[0];
  const teacherName=lookup('teachers',s.calendar_teacher_id||c?.terms?.teacher_id)?.name||c?.terms?.teacher_name||'';
  const isMinor=Boolean(s.is_minor||s.guardian_name||s.guardian_cpf);
  return [s.id,s.full_name,s.cpf||'',s.email||'',s.phone||'',s.birth_date||'',s.cep||'',s.address||'',isMinor?'sim':'nao',s.guardian_name||'',s.guardian_cpf||'',s.guardian_phone||'',s.guardian_email||'',s.guardian_birth_date||'',s.guardian_cep||'',s.guardian_address||'',studentCategory(s),teacherName,c?.terms?.package_name||'',c?.terms?.start_date||'',c?.terms?.end_date||''].map(esc).join(';');
 });
 const csv='\uFEFF'+headers.join(';')+'\n'+rows.join('\n');
 const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');
 a.href=url;a.download=`alunos_${(currentSchool().name||'escola').toLowerCase().replace(/[^a-z0-9]+/g,'_')}_${today()}.csv`;
 a.click();setTimeout(()=>URL.revokeObjectURL(url),3000);
 toast(`${db.students.length} aluno(s) exportados com ID para CSV.`);
 return csv;
}

async function sendLink(id){if(externalSignatureFor(id))throw new Error('Este contrato já usa assinatura externa.');const c=lookup('contracts',id);if(!c||!['draft','sent'].includes(c.status))throw new Error('Contrato indisponível para link.');
 const token=randomToken(),token_hash=await sha256(token),exp=new Date(Date.now()+7*86400000).toISOString();
 await save('contracts',{token_hash,token_expires_at:exp,status:'sent',sent_at:new Date().toISOString()},id);
 const link=location.href.split('#')[0]+'#pre-matricula/'+token;
 const phone=contactWhatsAppNumber(c),publicLink=link.startsWith('https://');
 showModal(`<div class="eyebrow">Matr\u00edcula digital</div><h2>Link de pré-matrícula</h2><p class="modal-intro">O interessado preencherá apenas os dados pessoais. Nenhum contrato será exibido ou assinado nesta etapa. Após o envio, a escola gerará o documento para assinatura manual.</p><div class="link-field" id="generatedLink"><a href="${safe(link)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);text-decoration:underline;word-break:break-all;">${safe(link)}</a></div><p class="notice">V\u00e1lido por 7 dias. Criar outro link invalida o anterior.</p>${!publicLink?'<p class="form-note">Este link usa 127.0.0.1 e s\u00f3 abre neste computador. O envio pelo WhatsApp estar\u00e1 dispon\u00edvel depois da publica\u00e7\u00e3o em HTTPS.</p>':''}<div class="form-footer"><button class="btn ghost" data-action="close">Fechar</button><button class="btn light" data-action="copyGenerated" data-id="${id}">Copiar link</button><button class="btn" data-action="shareWhatsApp" data-id="${id}" ${phone&&publicLink?'':'disabled title="Requer n\u00famero com DDD e link p\u00fablico HTTPS"'}>Enviar pelo WhatsApp</button><button class="btn" type="button" data-action="fillPreEnrollment" data-id="${id}">Preencher pré-matrícula agora →</button></div>`);
}

function adminPreEnrollmentModal(contractId){
 const c=lookup('contracts',contractId);
 if(!c)throw new Error('Contrato não encontrado.');
 const lead=lookup('leads',c.lead_id)||{};
 const i=db.interviews.find(v=>v.id===c.interview_id)||{};
 const p=lookup('packages',i.package_id||c.terms?.package_id);
 const t=c.terms||{};
 const isDuo=c.kind==='dupla';
 const minor=c.kind==='menor';
 const s1=c.student_snapshot?.student1||c.student_snapshot||{};
 const s2=c.student_snapshot?.student2||{};
 const readSingle=(k,fb='')=>s1[k]??fb;
 const readDuo2=(k,fb='')=>s2[k]??fb;

 const titleName=isDuo?`${safe(lead.name||'Aluno 1')} & ${safe(i.student2_name||lead.student2_name||'Aluno 2')}`:safe(lead.name||'Aluno');
 
 let formBody='';
 if(isDuo){
  formBody=`
   <div class="sign-step" style="margin-top:16px;">Dados do Aluno 1</div>
   <div class="form-grid">
    ${input('Nome completo do 1º aluno','s1_full_name',readSingle('full_name',lead.name))}
    ${input('CPF do 1º aluno','s1_cpf',readSingle('cpf'),'text',false)}
    ${input('E-mail do 1º aluno','s1_email',readSingle('email'),'email',false)}
    ${input('Data de nascimento do 1º aluno','s1_birth_date',readSingle('birth_date'),'date',false)}
    ${input('Telefone do 1º aluno','s1_phone',readSingle('phone',lead.phone),'tel',false)}
    ${input('CEP do 1º aluno','s1_cep',readSingle('cep'),'text',false)}
    <div class="wide">${input('Endereço completo do 1º aluno','s1_address',readSingle('address'),'text',false)}</div>
   </div>
   <div class="sign-step" style="margin-top:16px;">Dados do Aluno 2</div>
   <div class="form-grid">
    ${input('Nome completo do 2º aluno','s2_full_name',readDuo2('full_name',i.student2_name||lead.student2_name))}
    ${input('CPF do 2º aluno','s2_cpf',readDuo2('cpf'),'text',false)}
    ${input('E-mail do 2º aluno','s2_email',readDuo2('email'),'email',false)}
    ${input('Data de nascimento do 2º aluno','s2_birth_date',readDuo2('birth_date'),'date',false)}
    ${input('Telefone do 2º aluno','s2_phone',readDuo2('phone'),'tel',false)}
    ${input('CEP do 2º aluno','s2_cep',readDuo2('cep'),'text',false)}
    <div class="wide">${input('Endereço completo do 2º aluno','s2_address',readDuo2('address'),'text',false)}</div>
   </div>
   <h3 class="form-section" style="margin-top:18px;">Contratante e Assinatura</h3>
   <p class="muted">Defina quem assina o contrato com a escola:</p>
   <label class="field wide"><span>Quem assina o contrato</span>
    <select name="signer_student_index" id="adminPreSignerSelect">
     <option value="1">Aluno 1 assina como contratante</option>
     <option value="2">Aluno 2 assina como contratante</option>
     <option value="guardian">Responsável legal externo</option>
    </select>
   </label>
   <div id="adminPreGuardianSection" style="display:none;margin-top:14px;">
    <h3 class="form-section">Responsável Legal</h3>
    <div class="form-grid">
     ${input('Nome do responsável legal','guardian_name',readSingle('guardian_name',lead.guardian_name),'text',false)}
     ${input('Nascimento do responsável','guardian_birth_date',readSingle('guardian_birth_date'),'date',false)}
     ${input('CPF do responsável','guardian_cpf',readSingle('guardian_cpf'),'text',false)}
     ${input('Telefone do responsável','guardian_phone',readSingle('guardian_phone'),'tel',false)}
     ${input('E-mail do responsável','guardian_email',readSingle('guardian_email'),'email',false)}
     ${input('CEP do responsável','guardian_cep',readSingle('guardian_cep'),'text',false)}
     <div class="wide">${input('Endereço do responsável','guardian_address',readSingle('guardian_address'),'text',false)}</div>
    </div>
   </div>
  `;
 } else {
  formBody=`
   <div class="sign-step" style="margin-top:16px;">Dados do Aluno</div>
   <div class="form-grid">
    ${input('Nome completo do aluno','full_name',readSingle('full_name',lead.name))}
    ${input('CPF do aluno','cpf',readSingle('cpf'),'text',false)}
    ${input('E-mail do aluno','email',readSingle('email'),'email',false)}
    ${input('Data de nascimento','birth_date',readSingle('birth_date'),'date',false)}
    ${input('Telefone','phone',readSingle('phone',lead.phone),'tel',false)}
    ${input('CEP','cep',readSingle('cep'),'text',false)}
    <div class="wide">${input('Endereço completo','address',readSingle('address'),'text',false)}</div>
   </div>
   ${minor?`
   <h3 class="form-section" style="margin-top:18px;">Responsável legal</h3>
   <div class="form-grid">
    ${input('Nome do responsável','guardian_name',readSingle('guardian_name',lead.guardian_name),'text',false)}
    ${input('Nascimento do responsável','guardian_birth_date',readSingle('guardian_birth_date'),'date',false)}
    ${input('CPF do responsável','guardian_cpf',readSingle('guardian_cpf'),'text',false)}
    ${input('Telefone do responsável','guardian_phone',readSingle('guardian_phone'),'tel',false)}
    ${input('E-mail do responsável','guardian_email',readSingle('guardian_email'),'email',false)}
    ${input('CEP do responsável','guardian_cep',readSingle('guardian_cep'),'text',false)}
    <div class="wide">${input('Endereço do responsável','guardian_address',readSingle('guardian_address'),'text',false)}</div>
   </div>`:''}
  `;
 }

 const customFields=(t.custom_field_schema||[]).length?`
  <h3 class="form-section" style="margin-top:18px;">Informações adicionais</h3>
  <div class="form-grid">
   ${t.custom_field_schema.map(x=>input(safe(x.label),'extra_'+x.key,s1.custom_fields?.[x.key]||'','text',false)).join('')}
  </div>
 `:'' ;

 showModal(`
  <div class="eyebrow">Matrícula direta · Sem envio de link</div>
  <h2>Pré-matrícula de ${titleName}</h2>
  <p class="modal-intro">Preencha os dados do(s) aluno(s) diretamente no sistema. Os dados serão salvos e o contrato ficará pronto para elaboração e assinatura.</p>
  
  <div class="detail-grid" style="margin-top:14px;margin-bottom:18px;">
   <div class="detail-item"><span>Pacote / Formato</span><strong>${safe(t.package_name||p?.name||'Personalizado')}</strong></div>
   <div class="detail-item"><span>Aulas</span><strong>${safe(t.lessons_count)} · ${safe(t.weekly_frequency)}x/sem</strong></div>
   <div class="detail-item"><span>Valor total</span><strong>${money(t.total_amount)}</strong></div>
   <div class="detail-item"><span>Vigência</span><strong>${dateBR(t.start_date)} a ${dateBR(t.end_date)}</strong></div>
   <div class="detail-item"><span>Pagamento</span><strong>${safe(t.installments)}x de ${money(t.installment_amount)}</strong></div>
  </div>

  <form id="adminPreEnrollmentForm" data-contract-id="${safe(c.id)}" novalidate>
   ${formBody}
   ${customFields}
   <div id="adminPreEnrollmentError" class="notice error-notice" style="display:none;background:#fde8e8;color:#9b1c1c;border:1px solid #f87171;padding:12px 16px;border-radius:8px;margin-top:16px;font-weight:600;"></div>
   <div class="form-footer" style="margin-top:20px;">
    <button type="button" class="btn ghost" data-action="close">Cancelar</button>
    <button class="btn" type="submit">Concluir pré-matrícula</button>
   </div>
  </form>
 `);
}

async function completeAdminPreEnrollment(f){
 const contractId=f.dataset.contractId;
 const c=lookup('contracts',contractId);
 if(!c)throw new Error('Contrato não encontrado.');
 const errBox=$('#adminPreEnrollmentError');
 if(errBox){errBox.style.display='none';errBox.textContent='';}
 
 try{
  const d=formData(f);
  const isDuo=c.kind==='dupla';
  const minor=c.kind==='menor';
  let payload;
  if(isDuo){
   const s1Name=d.s1_full_name?.trim();
   const s2Name=d.s2_full_name?.trim();
   if(!s1Name)throw new Error('Informe o nome completo do 1º aluno.');
   if(!s2Name)throw new Error('Informe o nome completo do 2º aluno.');
   const s1Cpf=onlyDigits(d.s1_cpf)||null;
   const s2Cpf=onlyDigits(d.s2_cpf)||null;
   if(s1Cpf&&!cpfValid(s1Cpf))throw new Error('CPF do 1º aluno inválido.');
   if(s2Cpf&&!cpfValid(s2Cpf))throw new Error('CPF do 2º aluno inválido.');

   const isGuardian=d.signer_student_index==='guardian';
   let signerIdx=isGuardian?1:Number(d.signer_student_index||1);
   if(![1,2].includes(signerIdx))signerIdx=1;
   if(isGuardian){
    const gCpf=onlyDigits(d.guardian_cpf)||null;
    if(gCpf&&!cpfValid(gCpf))throw new Error('CPF do responsável legal inválido.');
   }
   const s1={
    full_name:s1Name,
    cpf:s1Cpf,
    email:d.s1_email?.trim()||null,
    birth_date:d.s1_birth_date||null,
    phone:onlyDigits(d.s1_phone)||null,
    cep:onlyDigits(d.s1_cep)||null,
    address:d.s1_address?.trim()||null,
    custom_fields:formDataExtras(f)
   };
   const s2={
    full_name:s2Name,
    cpf:s2Cpf,
    email:d.s2_email?.trim()||null,
    birth_date:d.s2_birth_date||null,
    phone:onlyDigits(d.s2_phone)||null,
    cep:onlyDigits(d.s2_cep)||null,
    address:d.s2_address?.trim()||null,
    custom_fields:{}
   };
   payload={
    student1:s1,
    student2:s2,
    signer_student_index:signerIdx,
    guardian_name:isGuardian?(d.guardian_name?.trim()||null):null,
    guardian_birth_date:isGuardian?(d.guardian_birth_date||null):null,
    guardian_cpf:isGuardian?(onlyDigits(d.guardian_cpf)||null):null,
    guardian_phone:isGuardian?(onlyDigits(d.guardian_phone)||null):null,
    guardian_email:isGuardian?(d.guardian_email?.trim()||null):null,
    guardian_address:isGuardian?(d.guardian_address?.trim()||null):null,
    guardian_cep:isGuardian?(onlyDigits(d.guardian_cep)||null):null,
    full_name:`${s1Name} & ${s2Name}`
   };
  } else {
   const fullName=d.full_name?.trim();
   if(!fullName)throw new Error('Informe o nome completo do aluno.');
   const cpf=onlyDigits(d.cpf)||null;
   if(cpf&&!cpfValid(cpf))throw new Error('CPF do aluno inválido.');
   if(minor){
    const gCpf=onlyDigits(d.guardian_cpf)||null;
    if(gCpf&&!cpfValid(gCpf))throw new Error('CPF do responsável legal inválido.');
   }
   payload={
    ...d,
    full_name:fullName,
    cpf,
    email:d.email?.trim()||null,
    birth_date:d.birth_date||null,
    phone:onlyDigits(d.phone)||null,
    cep:onlyDigits(d.cep)||null,
    address:d.address?.trim()||null,
    guardian_name:minor?(d.guardian_name?.trim()||null):null,
    guardian_birth_date:minor?(d.guardian_birth_date||null):null,
    guardian_cpf:minor?(onlyDigits(d.guardian_cpf)||null):null,
    guardian_phone:minor?(onlyDigits(d.guardian_phone)||null):null,
    guardian_email:minor?(d.guardian_email?.trim()||null):null,
    guardian_address:minor?(d.guardian_address?.trim()||null):null,
    guardian_cep:minor?(onlyDigits(d.guardian_cep)||null):null,
    custom_fields:formDataExtras(f)
   };
  }

  startBusy('Salvando pré-matrícula...');
  if(isPreexistingContract(c)){
   const {error:rpcErr}=await sb.rpc('activate_preexisting_contract',{p_contract_id:contractId});
   if(rpcErr){
    await save('contracts',{student_snapshot:payload,status:'signed',audit:{method:isDuo?'preexisting_admin_duo':'preexisting_admin',signature:'physical_prior',activated_by:ui.user.id},token_hash:null,token_expires_at:null},contractId);
    if(c.lead_id)await save('leads',{status:'convertido',crm_stage:'matriculado'},c.lead_id);
    if(c.interview_id)await save('interviews',{pipeline_status:'enrolled'},c.interview_id);
   }
   closeModal();
   await refresh();
   toast(`Matrícula preexistente ativada com sucesso! Em vigor até ${dateBR(c.terms?.end_date)}.`);
   return;
  }
  const {error:rpcErr}=await sb.rpc('admin_complete_pre_enrollment',{p_contract_id:contractId,p_student:payload});
  if(rpcErr){
   console.warn('Fallback admin_complete_pre_enrollment:', rpcErr);
   await save('contracts',{student_snapshot:payload,status:'pre_enrolled',token_hash:null,token_expires_at:null},contractId);
   if(c.lead_id){
    const leadUp={crm_stage:'pre_matricula_feita'};
    if(isDuo){leadUp.name=payload.student1.full_name;leadUp.student2_name=payload.student2.full_name;leadUp.guardian_name=payload.guardian_name;}
    else{leadUp.name=payload.full_name;leadUp.guardian_name=payload.guardian_name;}
    await save('leads',leadUp,c.lead_id);
   }
  }

  closeModal();
  await refresh();
  toast('Pré-matrícula concluída com sucesso!');
 }catch(err){
  const msg=err.message||String(err);
  if(errBox){errBox.style.display='block';errBox.textContent=msg;errBox.scrollIntoView({behavior:'smooth',block:'center'});}
  throw err;
 }
}

function exportProof(id){if(externalSignatureFor(id)?.status==='completed')return externalDownload(id,'signed');const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');const signed=!!c.signed_document_html,student=c.student_snapshot||lookup('students',c.student_id)||{};
 const html=signed?c.signed_document_html+`<p style="font:11px monospace;word-break:break-all">SHA-256: ${safe(c.signed_hash)}</p>`:`<article class="legal-document">${renderContract(c,student)}</article>`;
 downloadHTML(html,`${signed?'Contrato-assinado':'Contrato'}-${c.id.slice(0,8)}.html`);
 toast(signed?'Cópia assinada baixada. Você pode imprimir como PDF.':'Contrato com assinatura da escola baixado.');
}

async function embedOwnerSignature(originalBlob,signature,name){
 if(!signature)return originalBlob;
 const match=String(signature).match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
 if(!match)throw new Error('A assinatura cadastrada deve ser PNG ou JPG válido.');
 const zip=new window.PizZip(await originalBlob.arrayBuffer());
 const bytes=Uint8Array.from(atob(match[2]),c=>c.charCodeAt(0));
 const ext=match[1]==='jpeg'?'jpg':'png',file=`campanella-owner.${ext}`;
 const relFile='word/_rels/document.xml.rels',docFile='word/document.xml',typesFile='[Content_Types].xml';
 let rels=zip.file(relFile).asText();const rid='rIdCampanellaOwner';
 if(rels.includes(`Id="${rid}"`))throw new Error('Identificador DOCX duplicado.');
 rels=rels.replace('</Relationships>',`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${file}"/></Relationships>`);
 let types=zip.file(typesFile).asText();
 types=types.replace('</Types>',`<Override PartName="/word/media/${file}" ContentType="image/${match[1]}"/></Types>`);
 const nameXml=String(name||'Escola').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[x]));
 const drawing=`<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2000000" cy="780000"/><wp:docPr id="8999" name="Assinatura da escola"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="8999" name="Assinatura"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2000000" cy="780000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:t>CONTRATADA: ${nameXml}</w:t></w:r></w:p>`;
 let xml=zip.file(docFile).asText();
 const ownerMarker='__CAMPANELLA_OWNER_POSITION__';
 if(xml.includes(ownerMarker)){
  const inlineDrawing=drawing.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)?.[0];
  if(!inlineDrawing)throw new Error('Não foi possível incorporar a assinatura no Word.');
  xml=xml.replace(/<w:t(?:\s[^>]*)?>__CAMPANELLA_OWNER_POSITION__<\/w:t>/g,inlineDrawing);
 }else{const pos=xml.lastIndexOf('<w:sectPr');
  if(pos>=0)xml=xml.slice(0,pos)+drawing+xml.slice(pos);
  else xml=xml.replace('</w:body>',drawing+'</w:body>');
 }
 zip.file(docFile,xml);zip.file(relFile,rels);zip.file(typesFile,types);zip.file('word/media/'+file,bytes);
 return zip.generate({type:'blob',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',compression:'DEFLATE'});
}

async function downloadDocx(id){const c=lookup('contracts',id);if(!c)throw new Error('Contrato não encontrado.');if(!window.PizZip||!window.docxtemplater)throw new Error('Leitor Word não carregado.');let blob;
 let s=c.student_snapshot;
 if(c.kind==='dupla'){
  const s1=(s?.student1)||lookup('students',c.student_id)||{};
  const s2=(s?.student2)||(c.student2_id?lookup('students',c.student2_id):{});
  const signerIdx=c.signer_student_index||c.terms?.signer_student_index||1;
  s={...s,student1:s1,student2:s2,signer_student_index:signerIdx,full_name:`${s1.full_name||'Aluno 1'} & ${s2.full_name||'Aluno 2'}`};
 }else{
  s=s||lookup('students',c.student_id)||{};
 }
 if(!c.terms?.template_storage_path){throw new Error('Este contrato não tem modelo DOCX vinculado. Cadastre um modelo de contrato em Serviços e contratos > Modelos de contratos.');}
 const {data,error}=await sb.storage.from('campanella-contratos').download(c.terms.template_storage_path);if(error)throw error;blob=data;
 const z=new window.PizZip(await blob.arrayBuffer()),vals=valuesFor(c,s);
 const doc=new window.docxtemplater(z,{delimiters:{start:'<<',end:'>>'},paragraphLoop:true,linebreaks:true,nullGetter:()=>'',parser:tag=>({get:scope=>tag==='assinatura/contratado'?(EXTERNAL_SIGNATURE_ENABLED?'__CAMPANELLA_OWNER_POSITION__':'_______________________________________'):tag==='assinatura/contratante'?(EXTERNAL_SIGNATURE_ENABLED?'Assinatura digital registrada no comprovante eletrônico':'_______________________________________'):scope[tag.split('/')[0]]??''})});
 doc.render(vals);const signed=EXTERNAL_SIGNATURE_ENABLED?await embedOwnerSignature(doc.toBlob(),c.owner_signature_png,c.owner_name):doc.toBlob();const a=document.createElement('a'),url=URL.createObjectURL(signed);a.href=url;a.download=`Contrato-${c.id.slice(0,8)}.docx`;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
}

document.addEventListener('click',e=>{if(e.target.closest('#toast')){dismissToast();return;}if(!e.target.closest('.account-popover'))document.querySelectorAll('.account-popover[open]').forEach(d=>d.removeAttribute('open'));if(!e.target.closest('.contract-actions-dropdown'))document.querySelectorAll('.contract-actions-dropdown[open]').forEach(d=>d.removeAttribute('open'));});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){document.querySelectorAll('.account-popover[open]').forEach(d=>d.removeAttribute('open'));document.querySelectorAll('.contract-actions-dropdown[open]').forEach(d=>d.removeAttribute('open'));}if((e.key==='Enter'||e.key===' ')&&e.target.matches?.('.cal-editor-target')){e.preventDefault();e.target.click();}});
document.addEventListener('click',async e=>{
 const x=e.target.closest('[data-action]');if(!x||appBusy)return;
 // D79/D93: nunca tratar clique de abertura de <select> nem toggle de checkbox pelo roteador de click
 if(x.tagName==='SELECT'||(x.tagName==='INPUT'&&['checkbox','radio'].includes(x.type)))return;
 if(x.closest('#ccReportDrawerWrap'))return;
 document.querySelectorAll('.contract-actions-dropdown[open]').forEach(d=>{if(!d.contains(x))d.removeAttribute('open');});
 const {action,id,page,plan}=x.dataset;
 x.closest('.contract-actions-dropdown')?.removeAttribute('open');
 if(action==='toggleTheme'){window.toggleTheme();return;}
 if(action==='setTheme'){window.toggleTheme(x.dataset.theme);render();return;}
 if(action==='setThemeMode'){window.setThemeMode(x.dataset.mode);return;}
 if(action==='toggleNavGroup'){toggleNavGroup(x.dataset.group, e);return;}
 if(action==='toggleSidebar'){toggleSidebar();return;}
 if(!['calPortalRegenerate','calPortalRevoke','calPortalCopy','calPortalToggleCount','calCancelBlock','calCancelLesson','calDeleteLesson','calCancelStudentPause','calDeleteSlot','calRemoveSlot','calRevokeTeacher','calProfileMainTab','calProfileCalTab','calProfileReportSubtab','calProfileCalNav','calStudentLessonsTab','ccToggleSortDir','calV9MonthCellClick','calV9ToggleMultiSelect','calV9ClearSelectedDates','calV9FilterSelectedWeekday','calV9ToggleLegend','calV9CloseLegend','calV9StudentBarClear','calV9StudentBarSameWeekday','calV9StudentBarViewDay','interviewStage','removeStudent','teacherRemove','teacherToggle','removeEnrollment','cancelPendingEnrollment'].includes(action)) startBusy();
 try{
 if(action.startsWith('onb'))return await onboarding.action(action,x);
 if(action.startsWith('cal')||action.startsWith('cc'))return await calendar.action(action,x,e);
 if(action==='close')return closeModal();
 if(action==='showSignup'){$('#app').innerHTML=signupPage();return;}
 if(action==='showForgotPassword'){$('#app').innerHTML=forgotPasswordPage();return;}
 if(action==='backLogin'){if(passwordRecoveryRoute())await sb.auth.signOut();history.replaceState({},'',location.pathname);ui.user=null;$('#app').innerHTML=login();return;}
 if(action==='navigate'){if(ui.role==='teacher'&&page!=='calendar')throw new Error('Acesso restrito ao professor.');if(page==='licenses'&&!ui.isPlatformAdmin)throw new Error('Acesso negado.');if((page==='settings'||page.startsWith('settings-')||['templates','teachers','packages'].includes(page))&&ui.schoolId&&!canAdmin())throw new Error('Área restrita.');ui.page=page;ensureActiveNavGroupOpen();if(page==='calendar')await calendar.load();if(page!=='licenses')ui.newlyIssuedKey=null;ui.search='';ui.expiry='all';if(page==='leads')crm.resetTab?.();if(page==='directory')ui.studentTab='active';if(page==='students')ui.enrollmentTab='current';if(page==='contracts'){ui.contractTab='current';ui.contractStatus='all';}if(page==='interviews'){ui.interviewTab='current';ui.interviewStatus='all';}if(page==='licenses')await loadPlatformData();return render();}
 if(action==='logout'){refreshVersion++;await sb.auth.signOut();ui.user=null;ui.role=null;ui.schoolId=null;ui.isPlatformAdmin=false;ui.newlyIssuedKey=null;ui.page='dashboard';return await initialize();}
 if(action==='selectSchool')return await switchSchool(id);
 if(action==='showActivation')return activationModal();
 if(action==='configureSchoolSignature'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Assinatura eletrônica não disponível nesta versão.');return schoolSignatureModal();}
 if(action==='importStudents'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('alunos');const lim=schoolPlanLimits(),cur=currentSchoolActiveStudentsCount();if(!lim.isUnlimited&&cur>=lim.maxStudents){window.campanellaAlert(`Limite de alunos ativos atingido (${cur}/${lim.maxStudents} no plano ${lim.planName}). Para importar novos alunos, faça upgrade de plano ou adquira pacotes de +10 alunos.`,'Limite atingido');return contactUpgradeModal('alunos');}return studentImportModal();}
 if(action==='platformSchoolDetail'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');return platformSchoolDetail(id);}
 if(action==='issueRenewal'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');return schoolRenewalForm(id);}
 if(action==='deleteSchool'){if(!canAdmin())throw new Error('Acesso restrito');return showModal(`<div class="eyebrow">Zona de perigo</div><h2>Excluir ${safe(currentSchool().name)}?</h2><p class="modal-intro">Os cadastros serão bloqueados imediatamente. Você poderá restaurar a escola durante 30 dias; após isso, a exclusão definitiva eliminará os registros e os arquivos da unidade.</p><form id="deleteSchoolForm"><label class="field"><span>Digite exatamente: <strong>${safe(currentSchool().name)}</strong></span><input name="confirm_name" required autocomplete="off"></label><div class="form-footer"><button class="btn ghost" type="button" data-action="close">Cancelar</button><button class="btn danger" type="submit">Agendar exclusão</button></div></form>`);}
 if(action==='restoreSchool'){const schoolId=id||ui.schoolId;const targetSchool=ui.schools.find(x=>x.id===schoolId)||ui.platformSchools.find(x=>x.id===schoolId)||currentSchool();if(!isSuperAdmin(targetSchool))throw new Error('Somente o Administrador Super (dono) da escola pode restaurar a escola.');if(!await window.campanellaConfirm('Cancelar a exclusão e restaurar esta escola?'))return;const {error}=await sb.rpc('cancel_school_deletion',{p_school:schoolId});if(error)throw error;await loadSchools(ui.schoolId);if(ui.isPlatformAdmin)await loadPlatformData();toast('Exclusão cancelada.');return ui.schoolId?await refresh():render();}
 if(action==='issueLicense'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');return licenseCreateForm(plan||'essencial');}
 if(action==='manageLicense'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');return licenseManageForm(id);}
 if(action==='platformTransfer'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');return platformTransferForm(id);}
 if(action==='copyIssuedKey'){if(ui.newlyIssuedKey){await navigator.clipboard.writeText(ui.newlyIssuedKey);toast('Chave copiada.');}return;}
 if(action==='hideIssuedKey'){ui.newlyIssuedKey=null;return render();}
 if(action==='revokeRenewal'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');if(!await window.campanellaConfirm('Revogar esta chave de renovação?'))return;const {error}=await sb.rpc('revoke_school_renewal_key',{p_key:id});if(error)throw error;await loadPlatformData();toast('Chave revogada.');return render();}
 if(action==='revokeKey'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');if(!await window.campanellaConfirm('Revogar esta chave? Ela não poderá mais ser usada.'))return;const {error}=await sb.rpc('revoke_license_key',{p_key_id:id});if(error)throw error;await loadPlatformData();toast('Chave revogada.');return render();}
 if(action==='renameSchool'){if(!canAdmin())throw new Error('Apenas administradores.');return renameSchoolForm();}
  if(action==='editLead')return leadForm(id);
 if(action==='editPackage')return packageForm(id);
 if(action==='editInterview')return interviewForm(id);
 if(action==='startFiche'){const lead=lookup('leads',id);if(!lead||lead.status==='convertido')throw new Error('Lead indisponível.');if(!lead.ficha_iniciada_at)await save('leads',{ficha_iniciada_at:new Date().toISOString(),ficha_status:'open'},id);await refresh();return ficheCreatedPopup(id);}
 if(action==='navigateFiche'){const lead=lookup('leads',id),interview=db.interviews.find(i=>i.lead_id===id);ui.page='interviews';ui.search=lead?.name?.toLowerCase()||'';ui.interviewTab=lead?(['lost','archived'].includes(ficheStage(lead,interview))?ficheStage(lead,interview):'current'):'current';return render();}
 if(action==='externalPreview')return await externalPreview();
 if(action==='contactUpgradeSupport')return contactUpgradeModal(x?.dataset?.reason||'');
 if(action==='newContract'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('contratos');return contractForm(id);}
 if(action==='studentDetail')return await studentDetail(id);
 if(action==='retryStudentProfile')return await studentDetail(ui.studentId);
 if(action==='studentProfileBack'){ui.page=ui.studentReturnPage||'directory';ui.studentId=null;ui.search='';return render();}
 if(action==='editStudent'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('alunos');if(!id){const lim=schoolPlanLimits(),cur=currentSchoolActiveStudentsCount();if(!lim.isUnlimited&&cur>=lim.maxStudents){window.campanellaAlert(`Limite de alunos ativos atingido (${cur}/${lim.maxStudents} no plano ${lim.planName}). Para cadastrar novos alunos, faça upgrade de plano ou adquira pacotes de +10 alunos.`,'Limite atingido');return contactUpgradeModal('alunos');}}return await studentForm(id);}
 if(action==='editTeacher'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('professores');if(!id){const lim=schoolPlanLimits(),cur=currentSchoolActiveTeachersCount();if(!lim.isUnlimited&&cur>=lim.maxTeachers){window.campanellaAlert(`Limite de professores ativos atingido (${cur}/${lim.maxTeachers} no plano ${lim.planName}). Para cadastrar novos professores, faça upgrade de plano ou adquira professores adicionais.`,'Limite atingido');return contactUpgradeModal('professores');}}return teacherForm(id);}
 if(action==='teacherToggle'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('professores');const t=lookup('teachers',id);if(!t)throw new Error('Professor não encontrado.');if(t.active===false){const lim=schoolPlanLimits(),cur=currentSchoolActiveTeachersCount();if(!lim.isUnlimited&&cur>=lim.maxTeachers){window.campanellaAlert(`Não é possível reativar este professor: o limite do plano ${lim.planName} (${lim.maxTeachers} professores ativos) já foi atingido. Faça upgrade de plano ou adquira professores adicionais.`,'Limite atingido');return contactUpgradeModal('professores');}}if(!await window.campanellaConfirm(`${t.active!==false?'Desativar':'Reativar'} ${t.name}?`))return;await save('teachers',{active:t.active===false},id);toast(t.active!==false?'Professor desativado.':'Professor reativado.');return await refresh();}
 if(action==='teacherRemove'){const t=lookup('teachers',id);if(!t)throw new Error('Professor não encontrado.');const linked=db.interviews.some(i=>i.teacher_id===id)||db.interview_invites.some(i=>i.teacher_id===id)||(db.crm_appointments||[]).some(i=>i.teacher_id===id)||db.contracts.some(c=>c.terms?.teacher_id===id);
  if(linked){if(!await window.campanellaConfirm(`O professor ${t.name} possui histórico. Ele será DESATIVADO para preservar contratos e entrevistas. Continuar?`))return;await save('teachers',{active:false},id);toast('Professor desativado. Histórico preservado.');return await refresh();}
  if(!await window.campanellaConfirm(`Excluir DEFINITIVAMENTE o professor ${t.name}? Esta ação não pode ser desfeita.`,'Excluir professor','Excluir'))return;
  const {error}=await sb.from('teachers').delete().eq('school_id',ui.schoolId).eq('id',id);if(error){if(error.code==='23503'){await save('teachers',{active:false},id);toast('Professor vinculado a histórico: desativado em vez de excluído.');return await refresh();}throw error;}
  toast('Professor excluído.');return await refresh();}

 if(action==='inviteInterview')return inviteInterview(id);
 if(action==='manualEnrollment'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('matriculas');return manualEnrollmentForm(id,'new');}
 if(action==='manualOngoingEnrollment'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('matriculas');return manualEnrollmentForm(id,'ongoing');}
 if(action==='toggleSchedule'){const el=$('#scheduleEditor');if(el)el.hidden=!el.hidden;return;}
 if(action==='enrollmentTab'){ui.enrollmentTab=x.dataset.tab;ui.search='';return render();}
 if(action==='interviewTab'){ui.interviewTab=x.dataset.tab;ui.interviewStatus='all';ui.search='';return render();}
 if(action==='contractTab'){ui.contractTab=x.dataset.tab;ui.contractStatus='all';ui.expiry='all';ui.search='';return render();}
 if(action==='studentTab'){ui.studentTab=x.dataset.tab;ui.search='';return render();}
 if(action==='openInterviewContract'){const c=lookup('contracts',id);if(!c)throw new Error('Contrato vinculado não encontrado.');ui.page='contracts';ui.search='';render();return previewContract(c.id);}
 if(action==='interviewStage'){
  const stage=x.dataset.stage;if(!['open','lost','archived'].includes(stage))return;
  const lead=lookup('leads',id),item=db.interviews.find(i=>i.lead_id===id);
  if(!lead||lead.status==='convertido')throw new Error('Lead indisponível.');
  if(stage==='archived'||stage==='lost'){
   const actionLabel=stage==='archived'?'Arquivar a ficha':'Registrar desistência da ficha';
   if(!await window.campanellaConfirm(`${actionLabel} de "${lead.name}"?`,'Confirmar alteração',stage==='archived'?'Arquivar':'Registrar desistência'))return;
  }
  if(item)await save('interviews',{pipeline_status:stage,archived_at:stage==='archived'?new Date().toISOString():null},item.id);
  await save('leads',{ficha_status:stage,status:stage==='lost'?'perdido':stage==='open'?(item?'entrevistado':'novo'):lead.status},id);
  toast(stage==='archived'?'Ficha arquivada':stage==='lost'?'Desistência registrada':'Ficha retomada');
  await refresh();
  return render();
 }
 if(action==='exportStudentsCSV'){exportStudentsCSV();return;}
 if(action==='closeEnrollment'){return closeEnrollmentModal(id);}
 if(action==='manageScheduledCancellation'){return manageScheduledCancellationModal(id);}
 if(action==='undoScheduledCancellation'){
  if(!await window.campanellaConfirm('Desfazer o cancelamento agendado desta matrícula e restaurar as aulas canceladas por ele?','Desfazer cancelamento agendado','Desfazer'))return;
  const {data:res,error}=await sb.rpc('update_scheduled_cancellation',{p_enrollment_id:id,p_new_date:null});
  if(error)throw error;
  closeModal();await refresh();
  const rest=Number(res?.restored_lessons||0),pend=Number(res?.needs_reschedule_lessons||0);
  const parts=[];
  if(rest>0)parts.push(`${rest} aula(s) restaurada(s) no horário original`);
  if(pend>0)parts.push(`${pend} aula(s) enviada(s) para A reagendar`);
  toast(`Cancelamento agendado desfeito.${parts.length?' '+parts.join(' · ')+'.':''}`);
  return;
 }
 if(action==='contractAddendum'){return contractAddendumModal(id);}
 if(action==='removeEnrollment'){
  if(!canAdmin())throw new Error('Apenas administradores podem excluir matrículas.');
  const c=lookup('contracts',id);if(!c)throw new Error('Matrícula não encontrada.');
  const enrId=c.enrollment_id||enrollmentForContract(c)?.id;
  if(!enrId)throw new Error('Registro de matrícula não localizado.');
  const s=lookup('students',c.student_id),s2=c.student2_id?lookup('students',c.student2_id):null;
  const label=c.kind==='dupla'?`${s?.full_name||'Aluno 1'} & ${s2?.full_name||'Aluno 2'}`:(s?.full_name||lookup('leads',c.lead_id)?.name||'este aluno');
  const confirmMsg=`Excluir DEFINITIVAMENTE a matrícula de "${label}"? Isso apaga a matrícula, o contrato, as aulas e todo o histórico das aulas. Use só em caso de erro. Para encerrar uma matrícula normalmente, use Cancelar matrícula.`;
  if(!await window.campanellaConfirm(confirmMsg,'Excluir matrícula','Excluir'))return;
  startBusy('Excluindo matrícula...');
  try{
   const {error:rpcErr}=await sb.rpc('delete_enrollment_cascade',{p_school:ui.schoolId,p_enrollment_id:enrId});
   if(rpcErr)throw rpcErr;
   closeModal();
   toast('Matrícula excluída.');
   await refresh();
  }finally{
   finishBusy();
  }
  return;
 }
 if(action==='copyInterviewLink'){await navigator.clipboard.writeText($('#generatedLink').textContent);toast('Link de entrevista copiado.');return;}
 if(action==='editContractType')return typeForm(id);
 if(action==='viewContractType')return viewContractType(id);
 if(action==='toggleContractType'){const t=lookup('contract_types',id);if(!t)return;if(!t.active&&!analyzeContractMarkers(t.body_text||'',t.kind).valid)throw new Error('Corrija o DOCX antes de ativar este modelo. Abra Editar e confira a lista de campos.');await save('contract_types',{active:!t.active},id);toast('Disponibilidade alterada.');return refresh();}
 if(action==='removeContractType'){const t=lookup('contract_types',id);if(!t)return;const inUse=db.contracts.some(c=>c.contract_type_id===id);if(!await window.campanellaConfirm(inUse?'Modelo utilizado em contratos. Deseja desativá-lo para novas matrículas?':'Excluir definitivamente o modelo? Contratos já gerados não são alterados.'))return;if(inUse){await save('contract_types',{active:false},id);}else{for(const pkg of db.packages.filter(p=>p.contract_type_id===id))await save('packages',{contract_type_id:null},pkg.id);const {error}=await sb.from('contract_types').delete().eq('school_id',ui.schoolId).eq('id',id);if(error)throw error;}toast('Modelo atualizado.');return refresh();}
 if(action==='previewContract')return previewContract(id);
 if(action==='adjustOngoingBalance')return adjustOngoingBalanceModal(id);
 if(action==='attachOriginalPdf')return attachOriginalPdfModal(id);
 if(action==='viewOriginalPdf'){
  const c=lookup('contracts',id);
  if(!c?.pdf_url)throw new Error('PDF não encontrado ou não anexado.');
  window.open(c.pdf_url,'_blank');
  return;
 }
 if(action==='renew'){if(isCurrentSchoolCrmOnly())return contactUpgradeModal('rematriculas');return renewForm(id);}
 if(action==='externalSend'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Assinatura eletrônica indisponível nesta versão.');return externalSendForm(id);}
 if(action==='externalStatus'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Integração desativada.');const result=await v5Request('contract-signing',{action:'status',contractId:id});toast(`AssinAPI: ${result.providerStatus||result.localStatus||'pendente'}`);await refresh();return;}
 if(action==='externalCancel'){if(!await window.campanellaConfirm('Cancelar a solicitação de assinatura na AssinAPI?'))return;await v5Request('contract-signing',{action:'cancel',contractId:id});toast('Assinatura cancelada.');return refresh();}
 if(action==='externalRemind'){if(!await window.campanellaConfirm('Reenviar lembrete de assinatura?'))return;await v5Request('contract-signing',{action:'remind',contractId:id});toast('Lembrete enviado.');return;}
 if(action==='externalCopy'){const item=externalSignatureFor(id);if(!item?.signing_url)throw new Error('Link não disponível.');await navigator.clipboard.writeText(item.signing_url);toast('Link copiado.');return;}
 if(action==='externalShareWhatsApp'){const item=externalSignatureFor(id),c=lookup('contracts',id);if(!item?.signing_url||!c)throw new Error('Link n\u00e3o dispon\u00edvel.');openWhatsApp(c,item.signing_url);return;}
 if(action==='externalDownload')return externalDownload(id,'signed');
 if(action==='externalEvidence')return externalDownload(id,'certificate');
 if(action==='externalBackup'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Integração desativada.');await v5Request('google-drive-backup',{contractId:id});toast('Backup concluído no Google Drive.');await refresh();return;}
 if(action==='driveConnect'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Integração com Drive indisponível nesta versão.');const r=await v5Request('google-drive-oauth',{action:'start',schoolId:ui.schoolId});if(!/^https:\/\/accounts\.google\.com\//.test(r.authorizationUrl))throw new Error('Autorização Google inválida.');location.assign(r.authorizationUrl);return;}
 if(action==='driveDisconnect'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Integração com Drive indisponível nesta versão.');if(!await window.campanellaConfirm('Desconectar o Drive desta escola? Os arquivos já enviados não serão apagados.'))return;await v5Request('google-drive-oauth',{action:'disconnect',schoolId:ui.schoolId});toast('Drive desconectado.');return refresh();}
 if(action==='manualDownload')return await downloadManualContract(id);
 if(action==='manualConfirm')return await confirmManualContract(id);
 if(action==='activatePreexisting')return await activatePreexisting(id);
 if(action==='fillPreEnrollment'){return adminPreEnrollmentModal(id);}
 if(action==='sendContract'){await sendLink(id);return;}
 if(action==='downloadDocx')return await downloadDocx(id);
 if(action==='proof')return exportProof(id);
 if(action==='copyGenerated'){await navigator.clipboard.writeText($('#generatedLink').textContent);await save('contracts',{status:'sent',sent_at:new Date().toISOString()},id);toast('Link de matr\u00edcula copiado.');closeModal();return refresh();}
 if(action==='shareWhatsApp'){const link=$('#generatedLink')?.textContent||'',c=lookup('contracts',id);if(!c)throw new Error('Contrato n\u00e3o encontrado.');openWhatsApp(c,link);await save('contracts',{status:'sent',sent_at:new Date().toISOString()},id);closeModal();toast('WhatsApp aberto com a mensagem pronta para envio.');return refresh();}
 if(action==='removeLead'){if(!await window.campanellaConfirm('Excluir este lead? Contratos e fichas existentes impedem exclusão.','Excluir lead','Excluir'))return;const {error}=await sb.from('leads').delete().eq('school_id',ui.schoolId).eq('id',id);if(error)throw error;toast('Lead excluído.');return refresh();}
 if(action==='removeStudent'){
  const s=lookup('students',id);
  if(!s)throw new Error('Aluno não encontrado.');
  const linkedContracts=db.contracts.filter(c=>c.student_id===id||c.student2_id===id);
  const confirmMsg=linkedContracts.length
   ? `O aluno "${s.full_name}" possui ${linkedContracts.length} contrato(s)/matrícula(s) vinculado(s). Deseja excluir DEFINITIVAMENTE o aluno, seus contratos individuais e suas aulas na agenda? Esta ação não pode ser desfeita.`
   : `Excluir definitivamente o aluno "${s.full_name}"? Esta ação não pode ser desfeita.`;
  if(!await window.campanellaConfirm(confirmMsg,'Excluir aluno','Excluir'))return;
  let deleted=false;
  const {data:cascadeRes,error:cascadeErr}=await sb.rpc('delete_student_cascade',{p_school:ui.schoolId,p_student_id:id});
  if(!cascadeErr&&cascadeRes){
   deleted=true;
  }else if(!linkedContracts.length){
   const {data:rpcRes,error:rpcErr}=await sb.rpc('delete_student_without_contracts',{p_school:ui.schoolId,p_student_id:id});
   if(!rpcErr&&rpcRes)deleted=true;
  }
  if(!deleted){
   for(const c of linkedContracts){
    if(c.student_id===id&&c.student2_id){
     try{await sb.from('contracts').update({student_id:c.student2_id,student2_id:null,kind:'individual'}).eq('school_id',ui.schoolId).eq('id',c.id);}catch(_){}
    }else if(c.student2_id===id){
     try{await sb.from('contracts').update({student2_id:null}).eq('school_id',ui.schoolId).eq('id',c.id);}catch(_){}
    }else{
     try{await sb.from('calendar_lessons').delete().eq('school_id',ui.schoolId).eq('contract_id',c.id);}catch(_){}
     try{await sb.from('contracts').delete().eq('school_id',ui.schoolId).eq('id',c.id);}catch(_){}
    }
   }
   try{await sb.from('calendar_lessons').delete().eq('school_id',ui.schoolId).eq('student_id',id);}catch(_){}
   if(s.lead_id){try{await sb.from('leads').update({student_id:null}).eq('school_id',ui.schoolId).eq('id',s.lead_id);}catch(_){}}
   const {data:delRows,error:delErr}=await sb.from('students').delete().eq('school_id',ui.schoolId).eq('id',id).select('id');
   if(delErr)throw delErr;
   if(delRows?.length)deleted=true;
  }
  if(!deleted)throw new Error('Não foi possível concluir a exclusão do aluno.');
  if(ui.page==='student-profile'&&ui.studentId===id){ui.page=ui.studentReturnPage||'directory';ui.studentId=null;}
  toast('Aluno excluído.');
  return refresh();
 }
 if(action==='removePackage'){if(!await window.campanellaConfirm('Excluir pacote? Pacotes utilizados não podem ser excluídos.','Excluir pacote','Excluir'))return;const {error}=await sb.from('packages').delete().eq('school_id',ui.schoolId).eq('id',id);if(error)throw error;toast('Pacote excluído.');return refresh();}
 if(action==='cancelPendingEnrollment'){
  const c=lookup('contracts',id);if(!c)throw new Error('Matrícula não encontrada.');
  const enrId=c.enrollment_id||enrollmentForContract(c)?.id;
  if(!enrId)throw new Error('Registro de matrícula não localizado.');
  if(!await window.campanellaConfirm('Cancelar esta matrícula pendente e invalidar o contrato/link vinculado?','Cancelar matrícula','Cancelar matrícula'))return;
  startBusy('Cancelando matrícula...');
  try{
   const {error}=await sb.rpc('cancel_pending_enrollment',{p_school:ui.schoolId,p_enrollment_id:enrId});
   if(error)throw error;
   closeModal();
   toast('Matrícula cancelada.');
   await refresh();
  }finally{
   finishBusy();
  }
  return;
 }
 if(action==='adminSwitchInviteAccount'){await sb.auth.signOut();return adminInviteLanding(currentAdminInviteToken,null);}
 if(action==='switchToTeacherMode'){
  const t=myTeacherInActiveSchool();
  if(!t)throw new Error('Habilite sua conta como professor em Configurações da escola → Administradores e permissões.');
  ui.role='teacher';ui.teacherId=t.id||t.teacher_id;ui.teacherSchoolName=currentSchool().name||'Minha escola';
  await calendar.load();calendar.renderCalendar();return;
 }
 if(action==='switchToAdminMode'){
  if(!ui.schools.length)throw new Error('Sua conta não possui escolas administradas.');
  ui.role='admin';ui.schoolId=ui.schoolId||ui.schools[0].id;ui.page='dashboard';
  await refresh();return;
 }
 if(action==='adminToggleTeacher'){
  const enable=x.dataset.enable==='true',name=x.dataset.name||displayName();
  if(!enable&&!await window.campanellaConfirm(`Desativar a atuação como professor de ${name}? O acesso administrativo será mantido.`))return;
  const {error}=await sb.rpc('school_admin_toggle_teacher',{p_school:ui.schoolId,p_user_id:id,p_enable:enable,p_name:name});
  if(error){
   const adm=resolveSchoolAdminsList().find(a=>a.user_id===id);
   if(adm?.email&&adm.email!=='—'){
    const existing=db.teachers.find(t=>t.email?.toLowerCase()===adm.email.toLowerCase());
    await save('teachers',{name:name||adm.full_name,email:adm.email.toLowerCase(),active:enable},existing?.id);
   }else throw error;
  }
  toast(enable?'Administrador habilitado também como professor.':'Atuação como professor desativada.');
  return refresh();
 }
 if(action==='removeSchoolAdmin'){
  if(!isSuperAdmin())throw new Error('Somente o Administrador Super pode remover outros administradores.');
  if(!await window.campanellaConfirm(`Remover o acesso administrativo de ${x.dataset.email||'este usuário'} nesta escola?`,'Remover administrador','Remover'))return;
  const {error}=await sb.rpc('school_admin_remove_member',{p_school:ui.schoolId,p_user_id:id});if(error)throw error;
  toast('Administrador removido da escola.');return refresh();
 }
 if(action==='revokeAdminInvite'){
  if(!isSuperAdmin())throw new Error('Somente o Administrador Super pode revogar convites.');
  if(!await window.campanellaConfirm('Revogar este convite de administrador?'))return;
  const {error}=await sb.rpc('school_admin_revoke_invite',{p_school:ui.schoolId,p_invite_id:id});if(error)throw error;
  toast('Convite revogado.');return refresh();
 }
 if(action==='copyAdminInviteLink'){
  const token=x.dataset.token||'';
  const link=token?(location.origin+location.pathname+'#admin/'+token):($('#generatedAdminLink')?.textContent||'');
  if(!link)throw new Error('Link de convite indisponível.');
  await navigator.clipboard.writeText(link);toast('Link de convite copiado.');return;
 }
 }catch(error){errors(error)}finally{finishBusy()}
});
document.addEventListener('click',e=>{if(e.target.closest('#externalPreviewBtn'))externalPreview().catch(errors);});
document.addEventListener('campanella:preview-updated',e=>{if(e.target?.tagName==='FORM')syncContractExtraFields(e.target);});
document.addEventListener('toggle',event=>{
 const node=event.target;if(!node.matches?.('.contract-actions-dropdown'))return;
 if(node.open){
  document.querySelectorAll('.contract-actions-dropdown[open]').forEach(other=>{if(other!==node)other.open=false;});
  const rect=node.getBoundingClientRect(),menu=node.querySelector('.contract-actions-popover');
  const menuHeight=menu?.scrollHeight||180;
  const spaceBelow=window.innerHeight-rect.bottom;
  const spaceAbove=rect.top;
  node.classList.toggle('drop-up',spaceBelow<(menuHeight+12)&&spaceAbove>(menuHeight+12));
 }else{
  node.classList.remove('drop-up');
 }
},true);
window.addEventListener('resize',()=>{document.querySelectorAll('.contract-actions-dropdown[open]').forEach(d=>{d.open=false;});},{passive:true});

document.addEventListener('input',e=>{
 if(e.target.id==='platformSearch'){ui.platformSearch=e.target.value;const pos=e.target.selectionStart;render();const input=$('#platformSearch');if(input){input.focus();input.setSelectionRange(pos,pos);}return;}
 if(e.target.id==='search'){
  ui.search=e.target.value.toLowerCase();const pos=e.target.selectionStart;
  const view=ui.page==='leads'?null:ui.page==='interviews'?interviewsView():ui.page==='contracts'?contractsView():ui.page==='students'?studentsView():ui.page==='directory'?directoryView():null;
  if(view){$('#pageContent').innerHTML=view;$('#search').focus();$('#search').setSelectionRange(pos,pos);}
 }
 if(e.target.name?.startsWith('extra_'))e.target.dataset.manuallyEdited='1';
 if(e.target.name==='installments')e.target.dataset.userEdited='1';
 if(['total_amount','installments','installment_amount','first_installment_amount'].includes(e.target.name)&&['interviewForm','renewForm','manualEnrollmentForm','externalInterviewForm','contractAddendumForm'].includes(e.target.form?.id))updateInstallment(e.target.form,e.target.name);
 if(['start_date','end_date','first_due_date','second_due_date','lessons_count'].includes(e.target.name)&&['renewForm','manualEnrollmentForm','contractForm'].includes(e.target.form?.id))syncContractExtraFields(e.target.form);
 if(e.target.name==='start_date'&&/^2\d{3}-\d{2}-\d{2}$/.test(e.target.value)&&e.target.form?.querySelector('.cal-enrollment')){
  const isOngoing=e.target.form.elements.enrollment_origin?.value==='ongoing'||e.target.form.dataset.ongoing==='1';
  if(e.target.form.elements.cal_start_date)e.target.form.elements.cal_start_date.value=e.target.value;
  if(!isOngoing&&e.target.form.elements.enrollment_mode?.value!=='recurrence'){
   if(e.target.form.elements.end_date)e.target.form.elements.end_date.dataset.calManualEdited='0';
   if(e.target.form.elements.cal_manual_end)e.target.form.elements.cal_manual_end.dataset.calManualEdited='0';
  }
  calendar.autoPreview(e.target.form);
 }
 if(e.target.name==='end_date'&&['manualEnrollmentForm','interviewForm','renewForm'].includes(e.target.form?.id)&&e.target.form.elements.enrollment_mode?.value==='recurrence'){
  e.target.dataset.recurrenceManual='1';
  if(/^2\d{3}-\d{2}-\d{2}$/.test(e.target.value))calendar.autoPreview(e.target.form);
 }
 if(e.target.name==='end_date'&&e.target.form?.id==='externalInterviewForm'&&e.target.form.elements.enrollment_mode?.value==='recurrence'){
  e.target.dataset.recurrenceManual='1';
  if(/^2\d{3}-\d{2}-\d{2}$/.test(e.target.value))externalPreview().catch(errors);
 }
 if(e.target.form?.id==='calBulkSlotForm'){try{calendar.change(e.target);}catch(err){}}
});
document.addEventListener('change',async e=>{
 e.target.form?.querySelector('.form-submit-error-banner')?.remove();
 if(e.target.matches?.('[data-guardian-picker]')){
  const f=e.target.form;
  if(!f)return;
  const src=lookup('students',e.target.value);
  const setVal=(names,val)=>{
   for(const n of names){
    if(f.elements[n])f.elements[n].value=val||'';
   }
  };
  if(f.id==='studentForm'){
   setVal(['guardian_name'],src?.guardian_name);
   setVal(['guardian_birth_date'],src?.guardian_birth_date);
   setVal(['guardian_cpf'],src?.guardian_cpf);
   setVal(['guardian_phone'],src?.guardian_phone);
   setVal(['guardian_email'],src?.guardian_email);
   setVal(['guardian_cep'],src?.guardian_cep);
   setVal(['guardian_address'],src?.guardian_address);
  }else{
   setVal(['student2_new_guardian_name','s2_guardian_name'],src?.guardian_name);
   setVal(['student2_new_guardian_birth_date','s2_guardian_birth_date'],src?.guardian_birth_date);
   setVal(['student2_new_guardian_cpf','s2_guardian_cpf'],src?.guardian_cpf);
   setVal(['s2_guardian_rg'],src?.guardian_rg);
   setVal(['student2_new_guardian_phone','s2_guardian_phone'],src?.guardian_phone);
   setVal(['student2_new_guardian_email','s2_guardian_email'],src?.guardian_email);
   setVal(['student2_new_guardian_cep','s2_guardian_cep'],src?.guardian_cep);
   setVal(['student2_new_guardian_address','s2_guardian_address'],src?.guardian_address);
   updateDuoEnrollmentView(f);
  }
  return;
 }
 if((e.target.name==='create_contract'||e.target.name==='after_create')&&e.target.form?.id==='studentForm'){
  const sel=e.target.form.elements.calendar_teacher_id;
  const wants=e.target.value==='new'||e.target.value==='ongoing'||e.target.checked;
  if(sel&&wants&&!sel.value)sel.focus();
  return;
 }
 if(e.target.id==='leadKindSelect'||(e.target.name==='kind'&&e.target.form?.id==='leadForm')){
  const duo=e.target.value==='dupla';
  const f2=document.getElementById('leadStudent2Field');
  if(f2){
   f2.style.display=duo?'':'none';
   const inp=f2.querySelector('input');
   if(inp)inp.required=duo;
  }
  const f1=document.querySelector('#leadName1Field span');
  if(f1)f1.textContent=duo?'Nome do 1º interessado *':'Nome completo *';
  return;
 }
 if(e.target.id==='interviewKind'||(e.target.name==='kind'&&e.target.form?.id==='interviewForm')){
  const duo=e.target.value==='dupla';
  const f=e.target.form||document.getElementById('interviewForm');
  const f2=f?.querySelector('#interviewStudent2Field')||document.getElementById('interviewStudent2Field');
  if(f2)f2.style.display=duo?'':'none';
  const pkgSelect=f?.querySelector('#interviewPackage')||document.getElementById('interviewPackage');
  if(pkgSelect){
   const pool=db.packages.filter(x=>x.active&&(duo?x.kind==='dupla':x.kind!=='dupla'));
   pkgSelect.innerHTML=weeksOrCustom()+options(pool,pkgSelect.value);
   if(f?.elements.enrollment_mode?.value==='package'){
    onPackageSelection(f,lookup('packages',pkgSelect.value));
   }
  }
  return;
 }
 if(e.target.id==='externalKind'){
  const duo=e.target.value==='dupla';
  const f=e.target.form;
  const f2=$('#externalStudent2Field');
  if(f2)f2.style.display=duo?'':'none';
  const pkgSelect=$('#externalPackage');
  if(pkgSelect){
   const pool=(externalData?.packages||[]).filter(x=>duo?x.kind==='dupla':x.kind!=='dupla');
   pkgSelect.innerHTML=weeksOrCustom()+options(pool,pkgSelect.value);
   if(f?.elements.enrollment_mode?.value==='package'){
    onPackageSelection(f,pool.find(x=>x.id===pkgSelect.value));
   }
  }
  externalPreview().catch(errors);
  return;
 }
 if(e.target.matches('[data-onb-map], [data-onb-edit-line]')){onboarding.change(e);return;}
 if(['manualClassType','manualDuoStudent2','manualModality','student2Source','student2Select'].includes(e.target.id)){
  updateDuoEnrollmentView(e.target.form);
  return;
 }
 if(e.target.id==='preSignerSelect'||e.target.id==='adminPreSignerSelect'||e.target.id==='budgetSignerSelect'){
  const form=e.target.form;
  const isG=e.target.value==='guardian';
  const gSec=form?.querySelector('#preGuardianSection, #adminPreGuardianSection, #budgetGuardianSection');
  if(gSec){
   gSec.style.display=isG?'':'none';
   gSec.querySelectorAll('input').forEach(inp=>{
    inp.required=isG;
   });
  }
  return;
 }
 if(e.target.id==='budgetMinorToggle'){
  const form=e.target.form;
  const gSec=form?.querySelector('#budgetGuardianSection');
  if(gSec){
   gSec.style.display=e.target.checked?'':'none';
   gSec.querySelectorAll('input').forEach(inp=>{
    inp.required=e.target.checked;
   });
  }
  return;
 }
 if(e.target.name==='birth_date'&&e.target.form?.id==='budgetPreEnrollmentForm'){
  const val=e.target.value;
  if(val&&/^\d{4}-\d{2}-\d{2}$/.test(val)){
   const bYear=Number(val.slice(0,4));
   const nowYear=new Date().getFullYear();
   const isMinor=(nowYear-bYear)<18;
   const toggle=e.target.form.querySelector('#budgetMinorToggle');
   const gSec=e.target.form.querySelector('#budgetGuardianSection');
   if(isMinor&&toggle&&gSec){
    toggle.checked=true;
    gSec.style.display='';
   }
  }
 }
 if(e.target.name==='has_custom_first_installment'){
  toggleCustomFirstInstallment(e.target.form);
  return;
 }
 if(e.target.name==='has_special_discount'){
  toggleSpecialDiscount(e.target.form);
  return;
 }
 if(e.target.name==='first_due_date'){
  if(e.target.form?.elements.has_custom_first_installment?.checked){
   const second=e.target.form.elements.second_due_date;
   if(second&&(!second.value||second.dataset.auto!=='0')){
    second.value=plusMonth(e.target.value);
   }
  }
  syncContractExtraFields(e.target.form);
 }
 if(e.target.name==='second_due_date'){e.target.dataset.auto='0';syncContractExtraFields(e.target.form);}
 if(e.target.name==='calendar_teacher_id'&&e.target.form?.id==='studentForm'){
  const host=$('#studentScheduleHost');
  if(host)host.innerHTML=renderStudentScheduleHost(e.target.value,[]);
  return;
 }
 if(['manualEnrollmentMode','interviewEnrollmentMode','externalEnrollmentMode'].includes(e.target.id)){
  applyEnrollmentModeUI(e.target.form,e.target.value);
  if(e.target.form?.id==='externalInterviewForm')externalPreview().catch(errors);
  else calendar.autoPreview(e.target.form);
  return;
 }
 if(['manualContractType','contractType','renewContractType'].includes(e.target.id)){
  renderContractExtra();
  return;
 }
 if(e.target.name==='installments')e.target.dataset.userEdited='1';
 if(e.target.name==='start_date'&&e.target.form){
  const isOngoing=e.target.form.elements.enrollment_origin?.value==='ongoing'||e.target.form.dataset.ongoing==='1';
  if(!isOngoing&&e.target.form.elements.enrollment_mode?.value==='recurrence'&&e.target.form.elements.end_date&&!e.target.form.elements.end_date.value&&e.target.form.elements.end_date.dataset.recurrenceManual!=='1'&&/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)){
   const instCount=Math.max(1,Number(e.target.form.elements.installments?.value)||6);
   e.target.form.elements.end_date.value=plusMonth(e.target.value,instCount);
  }
  syncContractExtraFields(e.target.form);
 }
 if(e.target.id==='calBlocksPeriodSelect'||e.target.id==='calTeacherFilter'||e.target.id==='calV9TeacherFilter'||e.target.id==='ccReportsPeriodFilter'||e.target.id==='ccReportsHomeworkFilter'||e.target.id==='ccReportsUnrecordedFilter'||e.target.id==='splShowLessonCount'||e.target.form?.id==='calStudentSlotsForm'||e.target.form?.id==='calBulkSlotForm'||e.target.form?.id==='calStudentPauseForm'||e.target.name==='cal_student_teacher'||['end_date','cal_manual_end','cal_slot','cal_start_date'].includes(e.target.name)||(['start_date','lessons_count'].includes(e.target.name)&&e.target.form?.querySelector('.cal-enrollment'))||(e.target.name==='teacher_id'&&['manualEnrollmentForm','renewForm','crmLeadFicheForm'].includes(e.target.form?.id))){try{await calendar.change(e.target);syncContractExtraFields(e.target.form);}catch(err){errors(err);}return;}
 if(e.target.name==='docx_file'&&e.target.form?.id==='typeForm'){
  const file=e.target.files?.[0];if(!file){renderDocxReport(null);return;}
  const report=$('#docxValidation');if(report)report.textContent='Analisando campos e marcadores do DOCX…';
  try{const parsed=await importDocx(file);if(e.target.files?.[0]===file)renderDocxReport(parsed.report);}catch(error){if(report)report.innerHTML='<p class="docx-report-error">'+safe(error?.message||String(error))+'</p>';}finally{finishBusy()}return;
 }
 if(e.target.id==='typeKind'&&e.target.form?.id==='typeForm'){docxValidationCache=new WeakMap();const file=e.target.form.elements.docx_file.files?.[0];if(file){try{const parsed=await importDocx(file);renderDocxReport(parsed.report);}catch(error){renderDocxReport(null);}}else{const old=lookup('contract_types',e.target.form.dataset.id);if(old)renderDocxReport(analyzeContractMarkers(old.body_text||'',e.target.value),true);}return;}
 if(e.target.id==='licenseValidity'){
  const mode=e.target.value;
  $('#licensePeriodFields').innerHTML=mode==='days'?'<label class="field"><span>Quantidade de dias após a ativação</span><input name="validity_days" type="number" min="1" max="3650" value="30" required></label>':mode==='date'?`<label class="field"><span>Vencimento exato</span><input name="expires_on" type="date" min="${today()}" required></label>`:'<p class="form-note">Cortesia sem prazo, revogável pelo administrador da plataforma.</p>';
  return;
 }
 if(e.target.id==='licenseManageAction'){
  const mode=e.target.value;
  $('#licenseManageFields').innerHTML=mode==='extend'?'<label class="field"><span>Dias a adicionar</span><input type="number" name="days" min="1" max="3650" value="30" required></label>':mode==='set_date'?`<label class="field"><span>Novo vencimento</span><input type="date" name="expires_on" min="${today()}" required></label>`:'<p class="form-note">A alteração será registrada no histórico da licença.</p>';
  return;
 }
 if(e.target.id==='platformFilter'){ui.platformFilter=e.target.value;render();return;}
 if(e.target.matches('input[name="days"]')){const el=e.target.closest('.schedule-row')?.querySelector('input[type="time"]');if(el){el.disabled=!e.target.checked;if(e.target.checked&&!el.value)el.value='18:00';}}
 if(['interviewPackage','renewPackage','manualPackage','externalPackage'].includes(e.target.id)){
  const p=(e.target.id==='externalPackage'?externalData?.packages.find(x=>x.id===e.target.value):lookup('packages',e.target.value));onPackageSelection(e.target.form,p);
  if(['interviewPackage','manualPackage','renewPackage'].includes(e.target.id))calendar.autoPreview(e.target.form);
  if(e.target.id==='externalPackage'){const el=e.target.form.elements.type_option;if(el)el.removeAttribute('required');externalPreview().catch(errors);}
 }
 if(e.target.id==='externalTeacher'&&e.target.form?.id==='externalInterviewForm'){
  const host=$('#externalSlots');if(host)host.innerHTML=externalSlotPicker(e.target.value,[],Number(e.target.form.elements.weekly_frequency.value));
  const end=e.target.form.elements.end_date;if(end){end.dataset.manuallyEdited='';end.value='';}
  externalPreview().catch(errors);return;
 }
 if(e.target.form?.id==='externalInterviewForm'&&['interview_slot','weekly_frequency','lessons_count','start_date'].includes(e.target.name)){
  e.target.form.elements.end_date.dataset.manuallyEdited='';externalPreview().catch(errors);
 }
 if(e.target.form?.id==='externalInterviewForm'&&e.target.name==='end_date')e.target.dataset.manuallyEdited='1';
 if(['interviewForm','crmLeadFicheForm'].includes(e.target.form?.id)&&e.target.name==='teacher_id'){
  calendar.updateFormPicker(e.target.form);await calendar.autoPreview(e.target.form);return;
 }
 if(e.target.id==='expiryFilter'){ui.expiry=e.target.value;render();}
 if(e.target.id==='leadFilter'){ui.leadStatus=e.target.value;render();}
 if(e.target.id==='contractFilter'){ui.contractStatus=e.target.value;render();}
 if(e.target.id==='interviewFilter'){ui.interviewStatus=e.target.value;render();}
 if(['contractType','renewContractType','manualContractType'].includes(e.target.id))renderContractExtra();
 if(e.target.name==='kind'&&e.target.form?.id==='packageForm'){const selected=e.target.form.elements.contract_type_id;selected.innerHTML='<option value="">Nenhum · escolher na matrícula</option>'+options(db.contract_types.filter(t=>t.active),selected.value);}
 if(e.target.id==='studentMinor'){$('#guardianFields').innerHTML=guardianHTML({},e.target.checked);}
});

function normalizeStudentPhone(raw){
 const trimmed=String(raw||'').trim();
 if(!trimmed)return null;
 const digits=onlyDigits(trimmed);
 if(trimmed.startsWith('+')){
  if(digits.length<7||digits.length>15)throw new Error('Telefone internacional inválido (+DDI e número, 7 a 15 dígitos).');
  return '+'+digits;
 }
 let clean=digits;
 if(clean.startsWith('55')&&[12,13].includes(clean.length))clean=clean.slice(2);
 if(clean.length<7||clean.length>15)throw new Error('Informe um telefone válido com DDD (ou internacional com +DDI).');
 return clean;
}

document.addEventListener('submit',async event=>{
 const f=event.target;if(!f.id)return;event.preventDefault();
 if(appBusy){toast('Aguarde, a operação anterior ainda está em andamento.',true);return;}
 const btn=f.querySelector('button[type="submit"],button:not([type])');if(btn)btn.disabled=true;
 if(f.id!=='signForm')startBusy();
 try{
 if(f.id.startsWith('onb')){await onboarding.submit(f);return;}
 if(f.id.startsWith('cal')){await calendar.submit(f);return;}
 if(f.id==='inviteAdminForm'){
  if(!isSuperAdmin())throw new Error('Somente o Administrador Super pode convidar administradores.');
  const name=f.elements.full_name.value.trim(),email=f.elements.email.value.trim().toLowerCase(),alsoTeacher=!!f.elements.also_teacher?.checked;
  if(name.length<2)throw new Error('Informe o nome completo do administrador.');
  const {data,error}=await sb.rpc('school_admin_create_invite',{p_school:ui.schoolId,p_name:name,p_email:email,p_also_teacher:alsoTeacher});
  if(error){
   if(error.code==='PGRST202'||/school_admin_create_invite/i.test(error.message||''))throw new Error('Execute o arquivo sql/23_upgrade_v71_multi_admins_e_convites.sql no SQL Editor do Supabase para habilitar os convites de administrador.');
   throw error;
  }
  f.reset();await refresh();
  if(data?.already_member){toast('Este usuário já possui conta e foi vinculado como administrador da escola!');return;}
  const link=location.origin+location.pathname+'#admin/'+data.token;
  const waMsg=encodeURIComponent(`Olá, ${name}! Segue seu link exclusivo para acessar o painel administrativo da escola no Campanella:\n${link}`);
  const mailSubject=encodeURIComponent(`Convite de administrador · ${currentSchool().name||'Campanella'}`);
  const mailBody=encodeURIComponent(`Olá, ${name}!\n\nVocê foi convidado para a administração da escola no Campanella.\n\nAcesse o link abaixo para ativar sua conta e entrar no painel:\n${link}\n\nAtenciosamente,\n${displayName()}`);
  showModal(`<div class="fiche-popup"><div class="fiche-popup-symbol" aria-hidden="true">↗</div><div class="eyebrow">Convite de administrador</div><h2>Link exclusivo para ${safe(name)}</h2><p class="modal-intro">O link seguro foi gerado. <b>Envie este link para ${safe(email)}</b> (pelo WhatsApp ou por e-mail) para que ele crie a senha e ative o acesso administrativo${alsoTeacher?' e docente':''} na escola:</p><div class="link-field" id="generatedAdminLink">${safe(link)}</div><p class="form-note">Válido por 14 dias. Ao abrir o link, o convidado definirá sua senha ou entrará com sua conta existente.</p><div class="form-footer"><button class="btn ghost" type="button" data-action="close">Fechar</button><button class="btn" type="button" data-action="copyAdminInviteLink" data-token="${safe(data.token)}">Copiar link</button><a class="btn light" href="https://wa.me/?text=${waMsg}" target="_blank" rel="noopener">Enviar no WhatsApp</a><a class="btn light" href="mailto:${encodeURIComponent(email)}?subject=${mailSubject}&body=${mailBody}">Abrir no meu E-mail</a></div></div>`);
  return;
 }
 if(f.id==='adminInviteSignup'){
  const fullName=f.elements.full_name.value.trim(),email=f.elements.email.value.trim(),password=f.elements.password.value;
  if(fullName.length<2)throw new Error('Informe seu nome completo.');
  if(password.length<8||password!==f.elements.confirm.value)throw new Error('As senhas devem coincidir e ter pelo menos 8 caracteres.');
  const token=cleanTokenValue(currentAdminInviteToken||localStorage.getItem('campanella:v7:admin_convite'));
  currentAdminInviteToken=token;
  if(token)localStorage.setItem('campanella:v7:admin_convite',token);
  localStorage.setItem('campanella:v7:admin_email',email);
  localStorage.setItem('campanella:v7:admin_signup_done',email.toLowerCase());
  const redirect=location.origin+location.pathname+'?admin_convite='+encodeURIComponent(token);
  const {data:signup,error}=await sb.auth.signUp({email,password,options:{data:{full_name:fullName},emailRedirectTo:redirect}});
  if(error)throw error;
  if(signup.session){
   const {data:acc,error:accErr}=await sb.rpc('school_admin_accept_invite',{p_token:token});if(accErr)throw accErr;
   localStorage.removeItem('campanella:v7:admin_convite');localStorage.removeItem('campanella:v7:admin_signup_done');
   if(acc?.school_id)localStorage.setItem('campanella:escola:'+signup.session.user.id,acc.school_id);
   history.replaceState({},'',location.pathname);return initialize();
  }
  $('#app').innerHTML=authWrap(`<div class="eyebrow">Quase lá</div><h2>Confirme seu e-mail</h2><p class="muted">Enviamos um link de confirmação para <strong>${safe(email)}</strong>. Clique no link recebido por e-mail e, em seguida, entre abaixo com sua senha para acessar a escola.</p><form id="adminInviteLogin" class="auth-form" style="margin-top:16px"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(email)}" readonly></label><label class="field"><span>Senha cadastrada</span><input name="password" type="password" required></label><button class="btn" type="submit">Já confirmei meu e-mail · Entrar</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Voltar ao login</button>`);
  return;
 }
 if(f.id==='adminInviteLogin'){
  const {data:signIn,error}=await sb.auth.signInWithPassword({email:f.elements.email.value.trim(),password:f.elements.password.value});if(error)throw error;
  const token=cleanTokenValue(currentAdminInviteToken||localStorage.getItem('campanella:v7:admin_convite'));
  if(token){
   try{
    const {data:acc,error:accErr}=await sb.rpc('school_admin_accept_invite',{p_token:token});if(accErr)throw accErr;
    if(acc?.school_id&&signIn?.user?.id)localStorage.setItem('campanella:escola:'+signIn.user.id,acc.school_id);
   }catch(e){try{await sb.rpc('accept_my_pending_invites');}catch(_){}}
  }else{try{await sb.rpc('accept_my_pending_invites');}catch(_){}}
  localStorage.removeItem('campanella:v7:admin_convite');localStorage.removeItem('campanella:v7:admin_signup_done');
  history.replaceState({},'',location.pathname);return initialize();
 }
 if(f.id==='externalSignForm'){await externalSend(f);return;}
 if(f.id==='externalCodeForm'){if(!EXTERNAL_SIGNATURE_ENABLED)throw new Error('Assinatura eletrônica indisponível nesta versão.');await v5Request('contract-signing',{action:'verify',code:f.elements.code.value});return;}
 if(f.id==='externalInterviewForm'){await externalSave(f);return;}
 if(f.id==='profileForm'){const name=f.elements.full_name.value.trim();if(name.length<2||name.length>120)throw new Error('Informe um nome válido.');if(ui.role==='teacher')await calendar.updateTeacherProfile(name);const {data,error}=await sb.auth.updateUser({data:{full_name:name}});if(error)throw error;ui.user=data.user;toast('Perfil atualizado.');return render();}
 if(f.id==='profilePasswordForm'){const pwd=f.elements.password.value;if(pwd.length<8||pwd!==f.elements.password_confirm.value)throw new Error('A senha precisa ter pelo menos 8 caracteres e a confirmação deve coincidir.');const {data,error}=await sb.auth.updateUser({password:pwd});if(error)throw error;if(data?.user)ui.user=data.user;f.reset();toast('Senha atualizada.');return;}
 if(f.id==='schoolDetailsForm'){const d=formData(f);const {error}=await sb.rpc('update_school_details',{p_school:ui.schoolId,p_name:d.name,p_email:d.contact_email||'',p_phone:d.contact_phone||'',p_address:d.address||'',p_cnpj:d.cnpj||''});if(error)throw error;await loadSchools(ui.schoolId);toast('Informações da escola atualizadas.');return render();}
 if(f.id==='closeEnrollmentForm'){
  const id=f.dataset.id,d=formData(f);
  const closureType=d.closure_type==='term_end'?'term_end':'cancelled';
  const effDate=d.closed_date||today();
  if(closureType==='term_end'&&effDate>today())throw new Error('Encerramento por término só pode ser registrado para hoje ou data passada.');
  const {data:res,error}=await sb.rpc('close_enrollment',{p_contract_id:id,p_closure_type:closureType,p_closed_date:effDate,p_reason:d.reason?.trim()||null});
  if(error)throw error;
  closeModal();await refresh();
  if(res?.status==='scheduled_cancellation'){
   toast(`Cancelamento agendado para ${dateBR(effDate)}. A matrícula e o horário continuam ativos até essa data.`);
  }else if(closureType==='term_end'){
   toast(`Matrícula encerrada por término (${dateBR(effDate)}).`);
  }else{
   toast(`Matrícula cancelada (${dateBR(effDate)}).`);
  }
  return;
 }
 if(f.id==='updateScheduledCancellationForm'){
  const enrId=f.dataset.enrollment,d=formData(f);
  const newDate=d.new_date;
  if(!newDate)throw new Error('Informe a nova data do cancelamento agendado.');
  const {data:res,error}=await sb.rpc('update_scheduled_cancellation',{p_enrollment_id:enrId,p_new_date:newDate});
  if(error)throw error;
  closeModal();await refresh();
  if(res?.action==='extended'){
   const rest=Number(res?.restored_lessons||0),pend=Number(res?.needs_reschedule_lessons||0);
   const parts=[];
   if(rest>0)parts.push(`${rest} aula(s) restaurada(s)`);
   if(pend>0)parts.push(`${pend} aula(s) em A reagendar`);
   toast(`Cancelamento agendado alterado para ${dateBR(newDate)}.${parts.length?' '+parts.join(' · ')+'.':''}`);
  }else if(res?.action==='shortened'){
   toast(`Cancelamento agendado antecipado para ${dateBR(newDate)}. ${Number(res?.cancelled_lessons||0)} aula(s) cancelada(s).`);
  }else{
   toast(`Cancelamento agendado mantido para ${dateBR(newDate)}.`);
  }
  return;
 }
 if(f.id==='contractAddendumForm'){
  const id=f.dataset.id,d=formData(f);
  if(!d.reason?.trim())throw new Error('Informe o motivo ou descrição do aditivo contratual.');
  const origContract=lookup('contracts',id);
  const origEnd=origContract?.terms?.end_date||null;
  const changedEnd=Boolean(d.end_date&&origEnd&&d.end_date!==origEnd)||Boolean(d.end_date&&!origEnd);
  const changes={
   total_amount:Number(d.total_amount),
   total_extenso:amountWords(Number(d.total_amount)||0),
   installments:Number(d.installments)||1,
   installment_amount:Number(d.installment_amount),
   end_date:d.end_date,
   change_end_date:changedEnd,
   lessons_count:Number(d.lessons_count),
   discount_amount:d.discount_amount?.trim()||null,
   discount_until:d.discount_until||null,
   reason:d.reason.trim(),
   notes:d.reason.trim()
  };
  const {data,error}=await sb.rpc('apply_contract_addendum',{p_contract_id:id,p_data:changes});
  if(error)throw error;
  closeModal();await refresh();
  const pendingCount=Number(data?.pending_reschedule_count||0);
  if(pendingCount>0){
   const keptEnd=data?.end_date||origEnd||d.end_date;
   toast(`Aditivo registrado. ${pendingCount} aula(s) ficaram em A reagendar porque passariam do término do contrato (${dateBR(keptEnd)}). O término do contrato não foi alterado.`,true);
  }else{
   toast('Aditivo contratual registrado com sucesso.');
  }
  return;
 }
 if(f.id==='adjustBalanceForm'){
  const id=f.dataset.contract;
  const d=formData(f);
  const newRem=Number(d.new_remaining);
  const reason=d.reason?.trim();
  const ovPolicy=d.overflow_policy==='schedule_after_end'?'schedule_after_end':'to_reschedule';
  if(isNaN(newRem)||newRem<0)throw new Error('Informe um saldo de aulas válido.');
  if(!reason)throw new Error('Informe o motivo do ajuste.');
  const c=lookup('contracts',id);
  const {data,error}=await sb.rpc('adjust_ongoing_enrollment',{
   p_contract_id:id,
   p_data:{
    remaining_lessons:newRem,
    lessons_done_before:c?.terms?.ongoing?.lessons_done_before||c?.terms?.lessons_done_before||0,
    overflow_policy:ovPolicy
   },
   p_reason:reason,
   p_dry_run:false
  });
  if(error)throw error;
  closeModal();
  await refresh();
  toast(`Saldo de aulas ajustado com sucesso (${data?.new_remaining??newRem} aulas restantes).`);
  return;
 }
 if(f.id==='attachOriginalPdfForm'){
  const id=f.dataset.contract;
  const fileInput=f.querySelector('input[name="original_pdf_file"]');
  const file=fileInput?.files?.[0];
  if(!file)throw new Error('Selecione um arquivo PDF.');
  if(file.size>15*1024*1024)throw new Error('O arquivo excede o limite de 15MB.');
  const ext=file.name.split('.').pop().toLowerCase();
  const filePath=`${ui.schoolId}/contracts/${id}_original_${Date.now()}.${ext}`;
  const {error:upErr}=await sb.storage.from('contracts').upload(filePath,file,{upsert:true});
  if(upErr)throw upErr;
  const {data:urlData}=sb.storage.from('contracts').getPublicUrl(filePath);
  const pdfUrl=urlData?.publicUrl||filePath;
  const {error:dbErr}=await sb.from('contracts').update({pdf_url:pdfUrl}).eq('id',id);
  if(dbErr)throw dbErr;
  closeModal();
  await refresh();
  toast('Contrato PDF original anexado com sucesso.');
  return;
 }
 if(f.id==='deleteSchoolForm'){const {error}=await sb.rpc('schedule_school_deletion',{p_school:ui.schoolId,p_confirm_name:f.elements.confirm_name.value});if(error)throw error;closeModal();await loadSchools(ui.schoolId);toast('Exclusão agendada por 30 dias.');return refresh();}
 if(f.id==='renewSchoolKeyForm'){const {error}=await sb.rpc('redeem_school_renewal_key',{p_school:ui.schoolId,p_key:f.elements.key.value.trim()});if(error)throw error;await loadSchools(ui.schoolId);toast('Licença atualizada pela nova chave.');return refresh();}
 if(f.id==='issueRenewalForm'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');const d=formData(f);const {data,error}=await sb.rpc('issue_school_renewal_key',{p_school:f.dataset.school,p_kind:d.kind,p_validity_mode:d.validity_mode,p_validity_days:d.validity_mode==='days'?Number(d.validity_days):null,p_expires_on:d.validity_mode==='date'?d.expires_on:null,p_plan:d.plan||'essencial',p_extra_students_packs:Number(d.extra_students_packs)||0,p_extra_teachers:Number(d.extra_teachers)||0});if(error)throw error;ui.newlyIssuedKey=data.key;closeModal();await loadPlatformData();render();toast('Chave de renovação gerada. Copie agora.');return;}
 if(f.id==='signupForm'){const email=f.elements.email.value.trim(),password=f.elements.password.value;
  if(f.elements.name.value.trim().length<2)throw new Error('Informe seu nome completo.');
  if(password.length<8||password!==f.elements.password_confirm.value)throw new Error('Use uma senha de pelo menos 8 caracteres e confirme corretamente.');
  const {error}=await sb.auth.signUp({email,password,options:{data:{full_name:f.elements.name.value.trim()},emailRedirectTo:location.origin+location.pathname}});if(error)throw error;$('#app').innerHTML=signupSuccessPage();return;}
 if(f.id==='activationForm'){const key=f.elements.key.value.trim();const {data,error}=await sb.rpc('activate_school_license',{p_key:key});if(error)throw error;if($('#modal').open)closeModal();ui.page='dashboard';await loadSchools(data);if(ui.isPlatformAdmin)await loadPlatformData();toast('Escola ativada!');return refresh();}
 if(f.id==='issueLicenseForm'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');const d=formData(f);const mode=d.validity_mode;
  const args={p_recipient_name:d.recipient_name.trim(),p_recipient_email:d.recipient_email.trim(),p_school_name:d.school_name.trim(),p_kind:d.kind,p_validity_mode:mode,p_validity_days:mode==='days'?Number(d.validity_days):null,p_expires_on:mode==='date'?d.expires_on:null,p_plan:d.plan||'essencial',p_extra_students_packs:Number(d.extra_students_packs)||0,p_extra_teachers:Number(d.extra_teachers)||0};
  const {data,error}=await sb.rpc('issue_license_key',args);if(error)throw error;ui.newlyIssuedKey=data.key;closeModal();await loadPlatformData();render();toast('Chave gerada. Copie antes de sair desta página.');return;}
 if(f.id==='manageLicenseForm'){if(!ui.isPlatformAdmin)throw new Error('Acesso negado');const d=formData(f),args={p_school:f.dataset.school,p_action:d.action,p_days:d.action==='extend'?Number(d.days):null,p_expires_on:d.action==='set_date'?d.expires_on:null,p_note:d.note.trim()||null,p_plan:d.plan||null,p_extra_students_packs:d.extra_students_packs!=null?Number(d.extra_students_packs):null,p_extra_teachers:d.extra_teachers!=null?Number(d.extra_teachers):null};
  const {error}=await sb.rpc('manage_school_license',args);if(error)throw error;closeModal();await loadSchools(ui.schoolId);await loadPlatformData();await reloadLicenseState();toast('Licença atualizada.');return ui.schoolId?refresh():render();}
 if(f.id==='transferAdminForm'||f.id==='platformTransferForm'){const email=f.elements.email.value.trim(),schoolId=f.id==='transferAdminForm'?ui.schoolId:f.dataset.school;
  if(!await window.campanellaConfirm('Confirmar transferência da titularidade de Administrador Super?'))return;
  const {error}=await sb.rpc('transfer_school_admin',{p_school:schoolId,p_email:email});if(error)throw error;closeModal();await loadSchools();if(ui.isPlatformAdmin)await loadPlatformData();toast('Titularidade de Administrador Super transferida.');return ui.schoolId?refresh():render();}
 if(f.id==='loginForm'){const {error}=await sb.auth.signInWithPassword({email:f.elements.email.value,password:f.elements.password.value});if(error)throw error;await initialize();return;}
 if(f.id==='forgotPasswordForm'){
  const email=f.elements.email.value.trim();
  const redirectTo=location.origin+location.pathname+'?recuperar=1';
  const {error}=await sb.auth.resetPasswordForEmail(email,{redirectTo});
  if(error)throw error;
  $('#app').innerHTML=forgotPasswordPage('Se este e-mail estiver cadastrado, você receberá um link para redefinir a senha. Confira também o spam.');return;
 }
 if(f.id==='newPasswordForm'){
  const password=f.elements.password.value,confirmPassword=f.elements.password_confirm.value;
  if(password.length<8)throw new Error('A nova senha deve ter pelo menos 8 caracteres.');
  if(password!==confirmPassword)throw new Error('As senhas digitadas não conferem.');
  const {data:{session}}=await sb.auth.getSession();if(!session)throw new Error('Link de recuperação expirou. Solicite outro e-mail.');
  const {error}=await sb.auth.updateUser({password});if(error)throw error;
  await sb.auth.signOut();history.replaceState({},'',location.pathname);ui.user=null;ui.role=null;
  $('#app').innerHTML=login();toast('Senha atualizada! Entre com sua nova senha.');return;
 }
 if(f.id==='inviteInterviewForm'||f.id==='quickInterviewInviteForm'){
  const leadId=f.dataset.lead,teacherId=f.elements.teacher_id.value;
  if(!teacherId)throw new Error('Selecione professor.');
  const link=await createInterviewInviteLink(leadId,teacherId);
  await refresh();interviewInviteReady(link,leadId);return;
 }
 if(f.id==='csvForm'){
  if(isCurrentSchoolCrmOnly())throw new Error('O plano CRM não inclui gestão de alunos e importação em massa. Faça upgrade para o plano Essencial ou superior.');
  const lim=schoolPlanLimits(),curActive=currentSchoolActiveStudentsCount();
  if(!lim.isUnlimited&&curActive>=lim.maxStudents)throw new Error(`Limite de alunos ativos atingido (${curActive}/${lim.maxStudents} no plano ${lim.planName}). Adquira pacotes de +10 alunos antes de importar.`);
  const file=f.elements.csv_file.files[0];if(!file||file.size>300000)throw new Error('CSV deve ter no máximo 300 KB.');
  const rows=parseCSV(await file.text());if(rows.length>200)throw new Error('Importe no máximo 200 alunos por arquivo.');
  const cpfs=rows.map(x=>onlyDigits(x.cpf)).filter(Boolean),{data:existing,error:exerr}=await sb.from('students').select('cpf').eq('school_id',ui.schoolId).in('cpf',cpfs.length?cpfs:['-']);if(exerr)throw exerr;
  const seen=new Set((existing||[]).map(x=>onlyDigits(x.cpf))),report=[];let imported=0;
  for(const r of rows){try{
   const cpf=onlyDigits(r.cpf),birth=isoDate(r.data_nascimento),gBirth=isoDate(r.responsavel_data_nascimento),[y,m,d]=today().split('-').map(Number),[yy,mm,dd]=birth.split('-').map(Number);
   const age=y-yy-(m<mm||(m===mm&&d<dd)?1:0),minor=age<18;
   if(!cpfValid(cpf)||seen.has(cpf))throw new Error('CPF inválido ou já cadastrado');
   if(!/^\d{4}-\d{2}-\d{2}$/.test(birth)||birth>today()||age<0||age>115)throw new Error('Data de nascimento inválida');
   if(!r.nome_completo||!r.email||!r.telefone||!r.endereco||onlyDigits(r.cep).length!==8)throw new Error('Faltam dados obrigatórios');
   if(minor&&(!/^\d{4}-\d{2}-\d{2}$/.test(gBirth)||gBirth==='INVALID_DATE'||gBirth>today()))throw new Error('Data de nascimento do responsável inválida');
   if(minor&&(!r.responsavel_nome||!cpfValid(r.responsavel_cpf)||!r.responsavel_telefone||!r.responsavel_email||!r.responsavel_endereco||onlyDigits(r.responsavel_cep).length!==8||!gBirth))throw new Error('Dados do responsável incompletos');
   await save('students',{full_name:r.nome_completo,cpf,email:r.email,birth_date:birth,phone:r.telefone,address:r.endereco,cep:onlyDigits(r.cep),is_minor:minor,guardian_name:minor?r.responsavel_nome:null,guardian_birth_date:minor?gBirth:null,guardian_cpf:minor?onlyDigits(r.responsavel_cpf):null,guardian_phone:minor?r.responsavel_telefone:null,guardian_email:minor?r.responsavel_email:null,guardian_address:minor?r.responsavel_endereco:null,guardian_cep:minor?onlyDigits(r.responsavel_cep):null});seen.add(cpf);imported++;
  }catch(err){report.push(`Linha ${r.line}: ${err.message}`);}}
  closeModal();toast(`${imported} aluno(s) importados; ${report.length} linha(s) rejeitadas.`);await refresh();if(report.length)await window.campanellaAlert(report.slice(0,25).join('\n'),'Importação com pendências');return;
 }
 if(f.id==='renameSchoolForm'){
  if(!canAdmin())throw new Error('Acesso negado.');
  const {error}=await sb.from('schools').update({name:f.elements.name.value.trim()}).eq('id',ui.schoolId);if(error)throw error;
  closeModal();await loadSchools(ui.schoolId);toast('Nome da escola atualizado.');return refresh();
 }
 if(f.id==='leadForm'){
  const d=formData(f);
  const isDuo=d.kind==='dupla';
  const student2Name=isDuo?(d.student2_name?.trim()||null):null;
  if(isDuo&&!student2Name)throw new Error('Informe o nome do 2º interessado.');
  await save('leads',{name:d.name.trim(),student2_name:student2Name,kind:isDuo?'dupla':'individual',guardian_name:d.guardian_name?.trim()||null,phone:d.phone.trim()},f.dataset.id||undefined);
  toast('Lead salvo.');
 }
 else if(f.id==='packageForm'){const d=formData(f);if(+d.lessons_count<1||+d.weekly_frequency<1||+d.weekly_frequency>7)throw new Error('Confira aulas e frequência.');const durMonthsMap={mensal:1,trimestral:3,semestral:6,anual:12};const durMonths=d.duration_months?+d.duration_months:(durMonthsMap[d.duration_type]||null);await save('packages',{name:d.name.trim(),kind:d.kind,duration_type:d.duration_type||null,duration_months:durMonths,lessons_count:+d.lessons_count,weekly_frequency:+d.weekly_frequency,default_total:+d.default_total,active:d.active==='true',contract_type_id:d.contract_type_id||null},f.dataset.id||undefined);toast('Pacote salvo.');}
 else if(f.id==='interviewForm'){
  const mode=f.elements.enrollment_mode?.value||'package';
  const p=lookup('packages',f.elements.package_id.value),count=Number(f.elements.lessons_count.value),freq=Number(f.elements.weekly_frequency.value);
  if(mode!=='recurrence'&&(!Number.isInteger(count)||count<1||count>500))throw new Error('Quantidade e frequência inválidas.');
  if(!Number.isInteger(freq)||freq<1||freq>7)throw new Error('Quantidade e frequência inválidas.');
  const teacher=f.elements.teacher_id.value;
  const interviewer=f.elements.interviewer_teacher_id.value;
  if(!teacher||!interviewer)throw new Error('Escolha o entrevistador e o professor responsável pelas aulas.');
  const selected=[...f.querySelectorAll('input[name="cal_slot"]:checked')].map(x=>x.value);
  if(mode!=='recurrence'&&selected.length!==freq)throw new Error(`Selecione exatamente ${freq} horário(s) da agenda do professor.`);
  if(mode==='recurrence'&&!selected.length)throw new Error('Selecione pelo menos um horário da agenda do professor.');
  const planned=await calendar.applyTerms(f,{teacher_id:teacher,lessons_count:count,start_date:f.elements.start_date.value,enrollment_mode:mode,end_date:f.elements.end_date.value});
  f.elements.end_date.value=planned.end_date;
  const finalCount=planned.lessons_count||count;
  const values=financialFields(f,finalCount,freq);
  const schedules=planned.lesson_schedule.map(x=>({...x,slot_id:dbCalendarSlotId(x,selected)}));
  if(schedules.some(x=>!x.slot_id))throw new Error('Os horários selecionados não coincidem com a grade do professor. Atualize a ficha.');
  const isDuo=f.elements.kind?.value==='dupla';
  const student2Name=isDuo?(f.elements.student2_name?.value?.trim()||null):null;
  if(isDuo&&!student2Name)throw new Error('Informe o nome do 2º aluno para a ficha em dupla.');
  const leadName=f.elements.lead_name?.value?.trim();
  const guardianName=f.elements.guardian_name?.value?.trim()||null;
  const leadUpdate={};
  if(leadName)leadUpdate.name=leadName;
  leadUpdate.kind=isDuo?'dupla':'individual';
  leadUpdate.student2_name=student2Name;
  leadUpdate.guardian_name=guardianName;
  await save('leads',leadUpdate,f.dataset.lead);

  await saveInterview({lead_id:f.dataset.lead,package_id:(mode==='package'&&p)?p.id:null,enrollment_mode:mode,kind:isDuo?'dupla':'individual',student2_name:student2Name,lessons_count:finalCount,weekly_frequency:freq,interviewer_id:ui.user.id,interviewer_teacher_id:interviewer,calendar_slot_ids:selected,teacher_id:teacher,course:f.elements.course.value.trim(),pipeline_status:'open',archived_at:null,...values,lesson_schedule:schedules,weekly_days:planned.weekly_days,lesson_time:planned.lesson_time,notes:f.elements.notes.value},f.dataset.id||undefined);toast('Ficha inicial salva com os horários do professor.');
 }
 else if(f.id==='contractForm'){
  const lead=f.dataset.lead,l=lookup('leads',lead),i=db.interviews.find(v=>v.lead_id===lead),p=lookup('packages',i.package_id);
  const chosen=[...f.querySelectorAll('input[name="cal_slot"]:checked')].map(x=>x.value).sort();
  const initial=(i.calendar_slot_ids||[]).slice().sort();
  if(chosen.join(',')!==initial.join(',')){
   if(!await window.campanellaConfirm('Os novos horários substituirão os registrados na Ficha Inicial e passarão a ser os horários oficiais da matrícula. Confirmar?','Confirmar horários oficiais'))return;
  }
  const baseTerms=buildTerms(i,p);
  const isDuo=f.dataset.kind==='dupla'||i?.kind==='dupla'||p?.kind==='dupla'||l?.kind==='dupla';
  if(isDuo){
   baseTerms.student2_name=i.student2_name||l?.student2_name||'';
  }
  const plannedTerms=await calendar.applyTerms(f,baseTerms);
  const snapshot=snapshotFromForm(f,isDuo?'dupla':null,plannedTerms);
  if(p && ((p.kind||'individual')==='dupla')!==(snapshot.kind==='dupla'))throw new Error('Modalidade incompatível com o pacote.');
  const isPreexisting=f.elements.type_option?.value==='preexisting';
  if(isPreexisting){
   let student=l.student_id?lookup('students',l.student_id):db.students.find(s=>s.lead_id===lead);
   if(!student){
    student=await save('students',{lead_id:lead,full_name:l.name||'Aluno',phone:l.phone||null,guardian_name:l.guardian_name||null,is_minor:(snapshot.kind==='menor')});
    await save('leads',{student_id:student.id},lead);
   }
   let student2=null;
   if(isDuo){
    const s2Name=i.student2_name||l.student2_name||'Aluno 2';
    student2=await save('students',{full_name:s2Name,guardian_name:l.guardian_name||null,is_minor:false});
   }
   const studentSnapshot=isDuo?{student1:student,student2:student2,signer_student_index:1,full_name:`${student.full_name} & ${student2?.full_name||''}`}:student;
   const audit={method:isDuo?'preexisting_interview_duo':'preexisting_interview',signature:'physical_prior',created_by:ui.user.id};
   const contractPayload={lead_id:lead,student_id:student.id,student2_id:isDuo?student2?.id:null,signer_student_index:isDuo?1:null,interview_id:i.id,...snapshot,status:'signed',audit,student_snapshot:studentSnapshot,kind:isDuo?'dupla':snapshot.kind,created_by:ui.user.id};
   const created=await save('contracts',contractPayload);
   await save('leads',{status:'convertido',crm_stage:'matriculado'},lead);
   await save('interviews',{pipeline_status:'enrolled'},i.id);
   closeModal();
   await refresh();
   toast(`Matrícula ativada com sucesso! Contrato preexistente em vigor até ${dateBR(plannedTerms.end_date)}.`);
   if(student?.id)studentDetail(student.id);
   return;
  }
  const created=await save('contracts',{lead_id:lead,interview_id:i.id,...snapshot,kind:isDuo?'dupla':snapshot.kind,created_by:ui.user.id});toast('Pré-matrícula iniciada. Compartilhe o link de cadastro.');await refresh();await sendLink(created.id);return;
 }
 else if(f.id==='renewForm'){
  if(isCurrentSchoolCrmOnly())throw new Error('O plano CRM inclui apenas a gestão de leads e pipeline. Faça upgrade para o plano Essencial ou superior para realizar rematrículas.');
  await calendar.ensureEnrollmentDates(f);
  const original=lookup('contracts',f.dataset.original),p=lookup('packages',f.elements.package_id?.value);if(!original)throw new Error('Contrato anterior indisponível.');
  const s=lookup('students',original.student_id);if(!s)throw new Error('Aluno original indisponível.');
  const isDuo=(f.elements.enrollment_modality?.value||f.elements.class_type?.value)==='dupla';
  let student2=null,signerIdx=1;
  if(isDuo){
   const s2Source=f.elements.student2_source?.value||f.elements.student2_mode?.value||'existing';
   if(s2Source==='new'){
    const s2Name=(f.elements.s2_full_name?.value||f.elements.student2_new_name?.value||'').trim();
    if(!s2Name||s2Name.length<2)throw new Error('Informe o nome completo do 2º aluno.');
    const s2Birth=f.elements.s2_birth_date?.value||f.elements.student2_new_birth_date?.value||null;
    let s2Minor=!!f.elements.student2_new_is_minor?.checked;
    if(s2Birth&&/^\d{4}-\d{2}-\d{2}$/.test(s2Birth)){
     const [y,m,d]=today().split('-').map(Number),[yy,mm,dd]=s2Birth.split('-').map(Number);
     if((y-yy-(m<mm||(m===mm&&d<dd)?1:0))<18)s2Minor=true;
    }
    const s2GName=(f.elements.s2_guardian_name?.value||f.elements.student2_new_guardian_name?.value||'').trim()||null;
    if(s2GName)s2Minor=true;
    const s2Phone=normalizeStudentPhone(f.elements.s2_phone?.value||f.elements.student2_new_phone?.value||'');
    const s2Cpf=onlyDigits(f.elements.s2_cpf?.value||f.elements.student2_new_cpf?.value||'')||null;
    if(s2Cpf&&!cpfValid(s2Cpf))throw new Error('CPF do 2º aluno inválido.');
    const s2GCpf=s2Minor?(onlyDigits(f.elements.s2_guardian_cpf?.value||f.elements.student2_new_guardian_cpf?.value||'')||null):null;
    if(s2GCpf&&!cpfValid(s2GCpf))throw new Error('CPF do responsável do 2º aluno inválido.');
    student2=await save('students',{
     full_name:s2Name,
     phone:s2Phone,
     cpf:s2Cpf,
     email:(f.elements.s2_email?.value||f.elements.student2_new_email?.value||'').trim()||null,
     birth_date:s2Birth,
     cep:onlyDigits(f.elements.s2_cep?.value||'')||null,
     address:(f.elements.s2_address?.value||'').trim()||null,
     is_minor:s2Minor?true:(s2Birth?false:null),
     guardian_name:s2Minor?s2GName:null,
     guardian_cpf:s2GCpf,
     guardian_birth_date:s2Minor?(f.elements.s2_guardian_birth_date?.value||f.elements.student2_new_guardian_birth_date?.value||null):null,
     guardian_phone:s2Minor?normalizeStudentPhone(f.elements.s2_guardian_phone?.value||f.elements.student2_new_guardian_phone?.value||''):null,
     guardian_email:s2Minor?((f.elements.s2_guardian_email?.value||f.elements.student2_new_guardian_email?.value||'').trim()||null):null,
     guardian_cep:s2Minor?(onlyDigits(f.elements.s2_guardian_cep?.value||f.elements.student2_new_guardian_cep?.value||'')||null):null,
     guardian_address:s2Minor?((f.elements.s2_guardian_address?.value||f.elements.student2_new_guardian_address?.value||'').trim()||null):null
    });
   }else{
    const s2Id=f.elements.student2_id?.value;
    if(!s2Id)throw new Error('Selecione o 2º aluno para a rematrícula em dupla.');
    if(s2Id===s.id)throw new Error('O 2º aluno precisa ser diferente do 1º aluno.');
    student2=lookup('students',s2Id);
    if(!student2)throw new Error('2º aluno não encontrado.');
   }
   signerIdx=Number(f.elements.signer_student_index?.value||1);
   if(![1,2].includes(signerIdx))signerIdx=1;
  }
  const mode=f.elements.enrollment_mode?.value||'package';
  const count=Number(f.elements.lessons_count.value),freq=Number(f.elements.weekly_frequency.value);
  if(!Number.isInteger(count)||count<1||count>500||!Number.isInteger(freq)||freq<1||freq>7)throw new Error('Confira quantidade e frequência.');
  const teacherId=f.elements.teacher_id?.value||original.terms?.teacher_id;
  const courseName=f.elements.course?.value?.trim()||original.terms?.course||'Inglês';
  const fields=financialFields(f,count,freq);
  const terms={...original.terms,...fields,enrollment_mode:mode,package_id:(mode==='package'&&p)?p.id:null,package_name:mode==='recurrence'?'Recorrência até o fim':(p?.name||'Personalizado'),course:courseName,teacher_id:teacherId,teacher_name:lookup('teachers',teacherId)?.name||original.terms?.teacher_name||'',lessons_count:count,weekly_frequency:freq,signer_student_index:isDuo?signerIdx:null};
  delete terms.cancellation_notice_at;
  delete terms.cancellation_effective_date;
  delete terms.cancellation_reason;
  const plannedTerms=await calendar.applyTerms(f,terms);
  const snapshot=snapshotFromForm(f,isDuo?'dupla':null,plannedTerms);
  const isPreexisting=f.elements.type_option?.value==='preexisting';
  const enrollmentStatus=isPreexisting?'signed':'pre_enrolled';
  const audit=isPreexisting?{method:isDuo?'preexisting_renewal_duo':'preexisting_renewal',signature:'physical_prior',created_by:ui.user.id}:undefined;
  const studentSnapshot=isDuo
   ? {student1:{...s,custom_fields:{...snapshot.terms.custom_fields}},student2:{...student2,custom_fields:{...snapshot.terms.custom_fields}},signer_student_index:signerIdx,full_name:`${s.full_name} & ${student2.full_name}`}
   : {...s,custom_fields:{...snapshot.terms.custom_fields}};
  const renewed=await save('contracts',{
   lead_id:original.lead_id,
   student_id:original.student_id,
   student2_id:isDuo?student2.id:null,
   signer_student_index:isDuo?signerIdx:null,
   previous_contract_id:original.id,
   ...snapshot,
   kind:isDuo?'dupla':snapshot.kind,
   status:enrollmentStatus,
   audit,
   student_snapshot:studentSnapshot,
   created_by:ui.user.id
  });
  closeModal();
  ui.search='';ui.enrollmentTab='current';ui.contractTab='current';ui.contractStatus='all';ui.expiry='all';
  if(isPreexisting){
   await waitAndRefreshAfterActivation(s.id,renewed?.id);
   toast('Rematrícula ativada com sucesso (contrato preexistente).');
   await studentDetail(s.id);
   return;
  }
  ui.page='students';
  await refresh();
  toast('Rematrícula preparada: baixe o contrato sem assinaturas em Matrículas ou Contratos.');
  return;
 }
 else if(f.id==='manualEnrollmentForm'){
  if(isCurrentSchoolCrmOnly())throw new Error('O plano CRM inclui apenas a gestão de leads e pipeline. Faça upgrade para o plano Essencial ou superior para cadastrar matrículas.');
  const student=lookup('students',f.dataset.student),p=lookup('packages',f.elements.package_id.value);if(!student)throw new Error('Aluno não encontrado.');
  const isOngoing=f.elements.enrollment_origin?.value==='ongoing';
  const isFinalizing=!isOngoing||f.dataset.reviewed==='1';
  const isDuo=f.elements.class_type?.value==='dupla';
  let student2=null,signerIdx=1;
  if(isDuo){
   const s2Mode=f.elements.student2_mode?.value||'search';
   if(s2Mode==='new'){
    const s2Name=f.elements.student2_new_name?.value?.trim();
    if(!s2Name||s2Name.length<2)throw new Error('Informe o nome completo do 2º aluno.');
    const s2Minor=!!f.elements.student2_new_is_minor?.checked;
    const s2Phone=normalizeStudentPhone(f.elements.student2_new_phone?.value||'');
    const s2Cpf=onlyDigits(f.elements.student2_new_cpf?.value||'')||null;
    if(s2Cpf&&!cpfValid(s2Cpf))throw new Error('CPF do 2º aluno inválido.');
    const s2Email=f.elements.student2_new_email?.value?.trim()||null;
    const s2Birth=f.elements.student2_new_birth_date?.value||null;
    const s2GName=s2Minor?(f.elements.student2_new_guardian_name?.value?.trim()||null):null;
    const s2GCpf=s2Minor?(onlyDigits(f.elements.student2_new_guardian_cpf?.value||'')||null):null;
    if(s2GCpf&&!cpfValid(s2GCpf))throw new Error('CPF do responsável do 2º aluno inválido.');
    const s2GBirth=s2Minor?(f.elements.student2_new_guardian_birth_date?.value||null):null;
    const s2GPhone=s2Minor?normalizeStudentPhone(f.elements.student2_new_guardian_phone?.value||''):null;
    const s2GEmail=s2Minor?(f.elements.student2_new_guardian_email?.value?.trim()||null):null;
    const s2GCep=s2Minor?(onlyDigits(f.elements.student2_new_guardian_cep?.value||'')||null):null;
    const s2GAddr=s2Minor?(f.elements.student2_new_guardian_address?.value?.trim()||null):null;

    const lim=schoolPlanLimits(),cur=currentSchoolActiveStudentsCount();
    if(!lim.isUnlimited&&cur>=lim.maxStudents)throw new Error(`Limite de alunos ativos atingido (${cur}/${lim.maxStudents} no plano ${lim.planName}). Faça upgrade de plano ou adquira pacotes de +10 alunos.`);

    if(isFinalizing){
     student2=await save('students',{
      full_name:s2Name,
      phone:s2Phone,
      cpf:s2Cpf,
      email:s2Email,
      birth_date:s2Birth,
      is_minor:s2Minor?true:(s2Birth?false:null),
      guardian_name:s2GName,
      guardian_cpf:s2GCpf,
      guardian_birth_date:s2GBirth,
      guardian_phone:s2GPhone,
      guardian_email:s2GEmail,
      guardian_cep:s2GCep,
      guardian_address:s2GAddr
     });
    }else{
     student2={full_name:s2Name};
    }
   }else{
    const s2Id=f.elements.student2_id?.value;
    if(!s2Id)throw new Error('Selecione o 2º aluno para a matrícula em dupla.');
    if(s2Id===student.id)throw new Error('O 2º aluno precisa ser diferente do 1º aluno.');
    student2=lookup('students',s2Id);
    if(!student2)throw new Error('2º aluno não encontrado.');
   }
   signerIdx=Number(f.elements.signer_student_index?.value||1);
   if(![1,2].includes(signerIdx))signerIdx=1;
   if(isFinalizing&&student2?.id){
    await sb.rpc('close_prior_student_contracts',{p_school:ui.schoolId,p_student_ids:[student.id,student2.id],p_reason:'Migrado para turma em dupla'});
   }
  }
  if(f.elements.start_date&&f.elements.cal_start_date&&f.elements.start_date.value){
   f.elements.cal_start_date.value=f.elements.start_date.value;
  }
  await calendar.ensureEnrollmentDates(f);
  const mode=f.elements.enrollment_mode?.value||'package';
  const count=Number(f.elements.lessons_count.value),freq=Number(f.elements.weekly_frequency.value);
  if(!Number.isInteger(count)||count<1||count>500||!Number.isInteger(freq)||freq<1||freq>7)throw new Error('Confira quantidade e frequência.');
  const fields=financialFields(f,count,freq);
  const teacherId=f.elements.teacher_id.value;
  if(!teacherId)throw new Error('Selecione o professor.');
  const courseName=f.elements.course.value.trim();

  let remainingLessonsVal=null;
  const scheduleFromDate=isOngoing?(f.elements.schedule_from_date?.value||today()):null;
  const startDate=f.elements.start_date?.value;
  const endDate=f.elements.end_date?.value;

  if(isOngoing){
   const rawRem=f.elements.remaining_lessons?.value;
   if(rawRem===''||rawRem==null||Number.isNaN(Number(rawRem))||Number(rawRem)<0){
    throw new Error('Informe quantas aulas o aluno ainda tem a partir da data de corte.');
   }
   remainingLessonsVal=Number(rawRem);

   if(!startDate)throw new Error('Informe a data original de início do contrato.');
   if(!endDate)throw new Error('Informe a data de término do contrato.');
   if(startDate>scheduleFromDate){
    throw new Error('A data original de início do contrato deve ser anterior à data de corte (início dos agendamentos no sistema).');
   }
   if(endDate<scheduleFromDate){
    throw new Error('O término informado é anterior à data de início das aulas no sistema. Contratos já encerrados não devem ser cadastrados como matrícula em andamento.');
   }
   if(endDate<startDate){
    throw new Error('A data de término do contrato deve ser igual ou posterior à data de início.');
   }
   const cutoverDiffDays=Math.round((new Date(today())-new Date(scheduleFromDate))/(86400000));
   if(cutoverDiffDays>60){
    throw new Error('A data de corte não pode ser anterior a 60 dias do momento atual.');
   }
  }

  const doneBeforeVal=isOngoing?Number(f.elements.lessons_done_before?.value||Math.max(0,count-(remainingLessonsVal||0))):0;
  const rawOverflowPolicy=f.elements.overflow_policy?.value||'to_reschedule';
  const overflowPolicy=isOngoing?(rawOverflowPolicy==='schedule_after_end'?'schedule_after_end':'to_reschedule'):null;
  const overflowMakeupDays=null;
  const onboardingNote=isOngoing?(f.elements.onboarding_note?.value?.trim()||null):null;
  const remainingInstallments=isOngoing&&f.elements.remaining_installments?.value?Number(f.elements.remaining_installments.value):null;
  const nextDueDate=isOngoing&&f.elements.next_due_date?.value?f.elements.next_due_date.value:null;
  const remainingSource=isOngoing?(f.elements.remaining_source?.value||'manual'):null;
  const estimateMemory=isOngoing?(f._appliedEstimateMemory||null):null;

  const baseTerms={...fields,enrollment_mode:mode,package_id:(mode==='package'&&p)?p.id:null,package_name:mode==='recurrence'?'Recorrência até o fim':(p?.name||'Personalizado'),course:courseName,teacher_id:teacherId,teacher_name:lookup('teachers',teacherId)?.name||'',lessons_count:count,weekly_frequency:freq,signer_student_index:signerIdx,is_ongoing:isOngoing,schedule_from_date:scheduleFromDate,remaining_lessons:remainingLessonsVal,lessons_done_before:doneBeforeVal,remaining_source:remainingSource,estimate_memory:estimateMemory,overflow_policy:overflowPolicy,overflow_makeup_days:overflowMakeupDays,onboarding_note:onboardingNote,remaining_installments:remainingInstallments,next_due_date:nextDueDate};

  if(isOngoing&&f.dataset.reviewed!=='1'){
   const planResult=await calendar.plan(f,baseTerms);
   renderOngoingReviewStep(f,baseTerms,planResult.terms,planResult.preview);
   return;
  }
  const plannedTerms=await calendar.applyTerms(f,baseTerms);
  const snap=snapshotFromForm(f,isDuo?'dupla':null,plannedTerms);
  const selectedSlots=plannedTerms.calendar_v6?.slot_ids||[...f.querySelectorAll('input[name="cal_slot"]:checked')].map(x=>x.value);
  const schedules=(plannedTerms.lesson_schedule||fields.lesson_schedule||[]).map(x=>({...x,slot_id:x.slot_id||dbCalendarSlotId(x,selectedSlots)}));
  let leadId=student.lead_id;
  if(!leadId){
   const existingLead=db.leads.find(l=>l.name?.trim().toLowerCase()===student.full_name?.trim().toLowerCase()&&(!student.phone||l.phone===student.phone));
   if(existingLead){
    leadId=existingLead.id;
   }else{
    const leadSrc=isOngoing?'implantacao':'manual';
    const lead=await save('leads',{name:student.full_name,guardian_name:student.guardian_name,phone:student.phone||'',status:'convertido',source:leadSrc,crm_source:leadSrc});
    leadId=lead.id;
   }
   await save('students',{lead_id:leadId},student.id);
   student.lead_id=leadId;
  }
  let interview=db.interviews.find(x=>x.lead_id===leadId);
  const values={
   lead_id:leadId,
   package_id:(mode==='package'&&p)?p.id:null,
   enrollment_mode:mode,
   kind:isDuo?'dupla':'individual',
   student2_name:isDuo?(student2?.full_name||null):null,
   lessons_count:plannedTerms.lessons_count||count,
   weekly_frequency:plannedTerms.weekly_frequency||freq,
   interviewer_id:ui.user.id,
   interviewer_teacher_id:interview?.interviewer_teacher_id||teacherId,
   calendar_slot_ids:selectedSlots,
   teacher_id:teacherId,
   course:courseName,
   ...fields,
   end_date:plannedTerms.end_date||fields.end_date,
   lesson_schedule:schedules,
   weekly_days:plannedTerms.weekly_days||fields.weekly_days||[],
   lesson_time:plannedTerms.lesson_time||schedules[0]?.time||fields.lesson_time||'09:00'
  };
  interview=await saveInterview(values,interview?.id);

  let pdfUrl=null;
  const originalPdfFile=f.elements.original_contract_file?.files?.[0];
  if(originalPdfFile){
   if(originalPdfFile.type!=='application/pdf')throw new Error('O arquivo anexado deve ser um documento PDF.');
   if(originalPdfFile.size>10*1024*1024)throw new Error('O PDF do contrato original não pode ultrapassar 10 MB.');
   const path=`${ui.schoolId}/original_${student.id}_${Date.now()}.pdf`;
   const {error:upErr}=await sb.storage.from('contracts').upload(path,originalPdfFile,{upsert:true});
   if(!upErr){
    const {data:urlData}=sb.storage.from('contracts').getPublicUrl(path);
    pdfUrl=urlData?.publicUrl||path;
   }
  }

  const isPreexisting=isOngoing||f.elements.type_option?.value==='preexisting';
  const enrollmentStatus=(isOngoing||isPreexisting)?'signed':'pre_enrolled';
  const audit=isOngoing
    ? {method:isDuo?'ongoing_enrollment_duo':'ongoing_enrollment',signature:'physical_prior_onboarding',created_by:ui.user.id,onboarded_at:new Date().toISOString()}
    : (isPreexisting?{method:isDuo?'preexisting_enrollment_duo':'preexisting_enrollment',signature:'physical_prior',created_by:ui.user.id}:undefined);
  const studentSnapshot=isDuo
    ? {student1:{...student,custom_fields:{...snap.terms.custom_fields}},student2:{...student2,custom_fields:{...snap.terms.custom_fields}},signer_student_index:signerIdx,full_name:`${student.full_name} & ${student2.full_name}`}
    : {...student,custom_fields:{...snap.terms.custom_fields}};
  const contractPayload={
    lead_id:leadId,
    student_id:student.id,
    student2_id:isDuo?student2.id:null,
    signer_student_index:isDuo?signerIdx:null,
    kind:isDuo?'dupla':snap.kind,
    interview_id:interview.id,
    ...snap,
    terms:{
      ...snap.terms,
      is_ongoing:isOngoing,
      schedule_from_date:scheduleFromDate,
      remaining_lessons:remainingLessonsVal,
      remaining_source:remainingSource,
      estimate_memory:estimateMemory,
      lessons_done_before:doneBeforeVal,
      overflow_policy:overflowPolicy,
      overflow_makeup_days:null,
      onboarding_note:onboardingNote,
      ongoing:isOngoing?{
        schedule_from_date:scheduleFromDate,
        remaining_lessons:remainingLessonsVal,
        remaining_source:remainingSource,
        estimate_memory:estimateMemory,
        lessons_done_before:doneBeforeVal,
        overflow_policy:overflowPolicy,
        overflow_makeup_days:null,
        onboarding_note:onboardingNote,
        remaining_installments:remainingInstallments,
        next_due_date:nextDueDate
      }:null
    },
    enrollment_origin:isOngoing?'ongoing':'new',
    schedule_from_date:scheduleFromDate,
    onboarded_at:isOngoing?new Date().toISOString():null,
    pdf_url:pdfUrl||snap.pdf_url||null,
    status:enrollmentStatus,audit,
    student_snapshot:studentSnapshot,
    created_by:ui.user.id
  };
  const effectiveStartDate=contractPayload.terms?.start_date||startDate||null;
  const findRecentContract=async()=>{
   const twoMinAgo=new Date(Date.now()-120000).toISOString();
   let q=sb.from('contracts').select('*').eq('school_id',ui.schoolId).eq('student_id',student.id).gte('created_at',twoMinAgo).order('created_at',{ascending:false}).limit(1);
   if(isOngoing)q=q.eq('enrollment_origin','ongoing');
   if(effectiveStartDate)q=q.filter('terms->>start_date','eq',effectiveStartDate);
   const {data,error}=await q;
   if(error)throw error;
   return data&&data.length>0?data[0]:null;
  };
  let enrollment=null;
  if(isOngoing){
   enrollment=await findRecentContract();
  }
  if(!enrollment){
   try{
    enrollment=await save('contracts',contractPayload);
   }catch(err){
    if(isOngoing||/fetch|network|timeout/i.test(err?.message||'')){
     let checkCreated=null;
     try{checkCreated=await findRecentContract();}catch(_){throw err;}
     if(checkCreated)enrollment=checkCreated;else throw err;
    }else{
     throw err;
    }
   }
  }
  if(enrollment&&enrollment.id){
   const idx=db.contracts.findIndex(c=>c.id===enrollment.id);
   if(idx>=0)db.contracts[idx]=enrollment;else db.contracts.unshift(enrollment);
  }
  closeModal();
  ui.search='';ui.enrollmentTab='current';ui.contractTab='current';ui.contractStatus='all';ui.expiry='all';
  if(isOngoing){
   toast('Matrícula em andamento cadastrada com sucesso! Aulas futuras agendadas.');
   try{
    await waitAndRefreshAfterActivation(student.id,enrollment?.id);
   }catch(refreshErr){
    console.error('Erro ao atualizar dados após matrícula em andamento:',refreshErr);
    toast('Matrícula salva, mas não foi possível atualizar a tela agora. Recarregue a página.',true);
    return;
   }
   try{
    await studentDetail(student.id);
   }catch(detailErr){
    console.error('Erro ao abrir perfil após matrícula em andamento:',detailErr);
    toast('Matrícula salva, mas não foi possível abrir o perfil do aluno agora.',true);
   }
   return;
  }
  if(isPreexisting){
   await waitAndRefreshAfterActivation(student.id,enrollment?.id);
   toast('Matrícula ativada com sucesso (contrato preexistente).');
   await studentDetail(student.id);
   return;
  }
  ui.page='contracts';
  await refresh();
  toast('Cadastro pronto. Gere o contrato sem assinaturas na área Matrículas ou Contratos.');
  return;
 }
 else if(f.id==='teacherForm'){
  if(isCurrentSchoolCrmOnly())throw new Error('O plano CRM não inclui gestão de professores e agenda. Faça upgrade para o plano Essencial ou superior.');
  const willBeActive=f.elements.active.value==='true';
  const isEditing=!!f.dataset.id;
  const existingTeacher=isEditing?lookup('teachers',f.dataset.id):null;
  const wasActive=existingTeacher?existingTeacher.active!==false:false;
  if(willBeActive&&(!isEditing||!wasActive)){
   const lim=schoolPlanLimits(),cur=currentSchoolActiveTeachersCount();
   if(!lim.isUnlimited&&cur>=lim.maxTeachers)throw new Error(`Limite de professores ativos atingido (${cur}/${lim.maxTeachers} no plano ${lim.planName}). Faça upgrade de plano ou adquira adicionais.`);
  }
  const name=f.elements.name.value.trim(),email=f.elements.email.value.trim().toLowerCase();
  if(name.length<2||name.length>180||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)throw new Error('Informe nome e e-mail válidos.');
  if(db.teachers.some(t=>t.id!==f.dataset.id&&t.email?.toLowerCase()===email))throw new Error('Este e-mail já está associado a outro professor da escola.');
  await save('teachers',{name,email,active:willBeActive},f.dataset.id||undefined);toast('Professor salvo.');
 }
 else if(f.id==='studentForm'){
  if(isCurrentSchoolCrmOnly())throw new Error('O plano CRM não inclui gestão de alunos e matrículas. Faça upgrade para o plano Essencial ou superior.');
  if(!f.dataset.id){
   const lim=schoolPlanLimits(),cur=currentSchoolActiveStudentsCount();
   if(!lim.isUnlimited&&cur>=lim.maxStudents)throw new Error(`Limite de alunos ativos atingido (${cur}/${lim.maxStudents} no plano ${lim.planName}). Faça upgrade de plano ou adquira pacotes de +10 alunos.`);
  }else{
   if(f.dataset.loadedId&&f.dataset.id!==f.dataset.loadedId)throw new Error('Inconsistência nos dados do formulário. Feche e abra a edição novamente.');
   const targetStudent=lookup('students',f.dataset.id);
   if(!targetStudent)throw new Error('Aluno não encontrado para atualização.');
  }
  const subBtn=f.querySelector('button[type="submit"]');
  if(subBtn){subBtn.disabled=true;subBtn.textContent='Salvando...';}
  try{
   const d=formData(f),minor=Boolean(f.elements.is_minor.checked||d.guardian_name?.trim()||d.guardian_cpf?.trim());
   if(d.full_name.trim().length<2||d.full_name.trim().length>180)throw new Error('Informe o nome completo do aluno.');
   const phone=normalizeStudentPhone(d.phone);
   if(d.cpf&&!cpfValid(d.cpf))throw new Error('CPF inválido.');
   if(d.guardian_cpf&&!cpfValid(d.guardian_cpf))throw new Error('CPF do responsável inválido.');
   if(d.cep&&onlyDigits(d.cep).length!==8)throw new Error('CEP deve ter 8 dígitos.');
   if(d.birth_date){
    const bd=new Date(d.birth_date+'T12:00:00Z');if(!Number.isFinite(bd.valueOf())||d.birth_date>today())throw new Error('Nascimento inválido.');
    const [y,m,day]=today().split('-').map(Number),[sy,sm,sd]=d.birth_date.split('-').map(Number);
    const age=y-sy-(m<sm||(m===sm&&day<sd)?1:0);
    if(f.elements.is_minor.checked!==(age<18))throw new Error('A opção de menor de idade não confere com a data de nascimento.');
   }
   // D05: Checagem de possível cadastro duplicado
   const normName=d.full_name.trim().toLowerCase();
   const normCpf=onlyDigits(d.cpf);
   const normEmail=(d.email||'').trim().toLowerCase();
   const normPhone=phone;
   const currentStudentId=f.dataset.id||'';

   const dupMatch=(db.students||[]).find(st=>{
    if(st.id===currentStudentId)return false;
    if(normCpf&&onlyDigits(st.cpf)===normCpf)return true;
    if(normPhone&&normalizeStudentPhone(st.phone)===normPhone)return true;
    if(normEmail&&(st.email||'').trim().toLowerCase()===normEmail)return true;
    if(normName&&(st.full_name||'').trim().toLowerCase()===normName)return true;
    return false;
   });

   if(dupMatch&&!f.dataset.duplicateConfirmed){
    let matchField='dados cadastrais';
    if(normCpf&&onlyDigits(dupMatch.cpf)===normCpf)matchField='o mesmo CPF';
    else if(normPhone&&normalizeStudentPhone(dupMatch.phone)===normPhone)matchField='o mesmo telefone';
    else if(normEmail&&(dupMatch.email||'').trim().toLowerCase()===normEmail)matchField='o mesmo e-mail';
    else if(normName&&(dupMatch.full_name||'').trim().toLowerCase()===normName)matchField='o mesmo nome completo';

    const dupMsg=`Atenção: Já existe um aluno cadastrado nesta escola com ${matchField} (${dupMatch.full_name}).\n\nDeseja salvar o cadastro mesmo assim?`;
    if(!await window.campanellaConfirm(dupMsg,'Possível cadastro duplicado','Salvar mesmo assim','Voltar e revisar'))return;
    f.dataset.duplicateConfirmed='true';
   }
   const calendarManaged=!!f.dataset.id&&db.contracts.some(c=>(c.student_id===f.dataset.id||c.student2_id===f.dataset.id)&&c.terms?.calendar_v6&&['signed','pre_enrolled','ready_manual'].includes(c.status));
   let current_schedule=[],current_weekly_days=[],current_lesson_time=null,calendar_slot_ids=[];
   if(!calendarManaged){
    const checkedSlots=$$('input[name="cal_slot"]:checked',f);
    if(checkedSlots.length){
     const allSlots=calendar.data?.()?.slots||[];
     calendar_slot_ids=checkedSlots.map(c=>c.value);
     const chosen=calendar_slot_ids.map(id=>allSlots.find(sl=>sl.id===id)).filter(Boolean);
     current_schedule=chosen.map(s=>({day:s.weekday,time:s.time,duration_minutes:s.duration}));
     current_weekly_days=chosen.map(s=>s.weekday);
     current_lesson_time=chosen[0]?.time||null;
    }
   }
   const teacherForStudent=calendarManaged?db.students.find(x=>x.id===f.dataset.id)?.calendar_teacher_id||db.contracts.find(c=>(c.student_id===f.dataset.id||c.student2_id===f.dataset.id)&&c.terms?.calendar_v6&&['signed','pre_enrolled','ready_manual'].includes(c.status))?.terms?.teacher_id:f.elements.calendar_teacher_id?.value||null;
   const afterCreate=f.elements.after_create ? (f.querySelector('input[name="after_create"]:checked')?.value||'none') : (f.elements.create_contract?.checked?'new':'none');
   const wantsEnrollment=afterCreate==='new'||afterCreate==='ongoing';
   if(!teacherForStudent&&wantsEnrollment){
    f.elements.calendar_teacher_id?.focus();
    throw new Error('Selecione o professor antes de preparar a matrícula.');
   }
   const payload={calendar_teacher_id:teacherForStudent,calendar_slot_ids,full_name:d.full_name.trim(),cpf:onlyDigits(d.cpf)||null,email:d.email.trim()||null,birth_date:d.birth_date||null,phone,address:d.address||null,cep:onlyDigits(d.cep)||null,is_minor:minor?true:(d.birth_date?false:null),...(calendarManaged?{}:{current_schedule,current_weekly_days,current_lesson_time}),
   guardian_name:minor?(d.guardian_name||null):null,guardian_birth_date:minor?(d.guardian_birth_date||null):null,guardian_cpf:minor?(onlyDigits(d.guardian_cpf)||null):null,guardian_phone:minor?normalizeStudentPhone(d.guardian_phone):null,guardian_email:minor?(d.guardian_email||null):null,guardian_address:minor?(d.guardian_address||null):null,guardian_cep:minor?(onlyDigits(d.guardian_cep)||null):null};
   const saved=await save('students',payload,f.dataset.id||undefined);toast('Aluno salvo.');await refresh();if(!f.dataset.id&&wantsEnrollment){manualEnrollmentForm(saved.id,afterCreate==='ongoing'?'ongoing':'new');return;}if(f.dataset.id){await studentDetail(saved.id);return;}closeModal();return;
  }finally{
   if(subBtn){subBtn.disabled=false;subBtn.textContent='Salvar cadastro';}
  }
 }
 else if(f.id==='scheduleForm'){
  if(db.contracts.some(c=>c.student_id===f.dataset.id&&c.terms?.calendar_v6&&['signed','pre_enrolled','ready_manual'].includes(c.status)))throw new Error('Esta matrícula usa o calendário V6. Reagende cada aula no calendário para evitar divergências.');
  const schedule=readSchedule(f);
  await save('students',{current_schedule:schedule,current_weekly_days:schedule.map(x=>x.day),current_lesson_time:schedule[0].time},f.dataset.id);toast('Horário atual alterado sem modificar contratos.');await refresh();await studentDetail(f.dataset.id);return;
 }
 else if(f.id==='ownerForm'){
  const file=f.elements.signature_file.files[0];let data=db.school_settings[0]?.owner_signature_png||null;
  if(file){if(!['image/png','image/jpeg'].includes(file.type)||file.size>90000)throw new Error('Use PNG/JPG com tamanho máximo de 90 KB.');data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(new Error('Imagem inválida'));r.readAsDataURL(file);});}
  const payload={id:true,school_id:ui.schoolId,owner_name:f.elements.owner_name.value.trim(),owner_signature_png:data};
  const {error}=await sb.from('school_settings').upsert(payload,{onConflict:'school_id'});if(error)throw error;closeModal();toast('Assinatura da escola salva.');
 }
 else if(f.id==='typeForm'){
  const d=formData(f),file=f.elements.docx_file.files[0],old=lookup('contract_types',f.dataset.id)||{};
  if(!file&&!old.template_storage_path)throw new Error('Envie o arquivo DOCX do contrato.');
  let fields=old.fields||[],body_text=old.body_text,template_html=old.template_html,template_storage_path=old.template_storage_path;
  if(file){const parsed=await importDocx(file);if(!parsed.report.valid){renderDocxReport(parsed.report);throw new Error('Corrija o documento Word. A lista completa está abaixo do campo de upload.');}fields=parsed.fields;body_text=parsed.body_text;template_html=parsed.template_html;
   const name=ui.schoolId+'/'+crypto.randomUUID()+'.docx';const {error}=await sb.storage.from('campanella-contratos').upload(name,file,{contentType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',upsert:false});if(error)throw error;template_storage_path=name;
  }
  if(!file){const report=analyzeContractMarkers(body_text||'',d.kind);renderDocxReport(report,true);if(!report.valid)throw new Error('Este modelo antigo precisa de um DOCX corrigido antes de salvar: '+report.issues[0].message);}
  const saved=await save('contract_types',{name:d.name.trim(),kind:d.kind,body_text,template_html,template_storage_path,fields,active:!!f.elements.active.checked},f.dataset.id||undefined);
  const chosen=new Set($$('input[name="linked_package"]:checked',f).map(x=>x.value));
  for(const pkg of db.packages){const next=chosen.has(pkg.id)?saved.id:pkg.contract_type_id===saved.id?null:pkg.contract_type_id;if(next!==pkg.contract_type_id)await save('packages',{contract_type_id:next},pkg.id);}
  toast('Modelo e associações salvos.');
 }
 else if(f.id==='adminPreEnrollmentForm'){await completeAdminPreEnrollment(f);return;}
 else if(f.id==='preEnrollmentForm'){await completePreEnrollment(f);return;}
 else if(f.id==='budgetPreEnrollmentForm'){await completeBudgetPreEnrollment(f);return;}
 else return;
 closeModal();await refresh();
 }catch(error){
  if($('#modal')?.open&&f){
   let banner=f.querySelector('.form-submit-error-banner');
   if(!banner){
    banner=document.createElement('div');
    banner.className='notice form-submit-error-banner';
    banner.style.cssText='background:#fde8e8;color:#9b1c1c;border:1px solid #f87171;padding:10px 14px;border-radius:8px;margin-top:12px;font-weight:600;';
    const footer=f.querySelector('.form-footer');
    if(footer)f.insertBefore(banner,footer);else f.appendChild(banner);
   }
   banner.textContent=error?.message||String(error);
  }
  errors(error);
 }finally{
  finishBusy();
  if(btn)btn.disabled=false;
  const btnAct=f?.querySelector?.('#btnConfirmActivateOngoing');
  if(btnAct){btnAct.disabled=false;btnAct.innerHTML='Ativar matrícula e agendar aulas';}
  const btnBck=f?.querySelector?.('#btnBackToFormEdit');
  if(btnBck)btnBck.disabled=false;
 }
});

function formDataExtras(f){const o={};for(const [key,value] of new FormData(f).entries()){if(key.startsWith('extra_'))o[key.slice(6)]=String(value).trim();}return o;}

// Área pública da ficha inicial: acessível pelo link exclusivo gerado pela escola.
let externalToken='',externalData=null;
async function externalAPI(payload){const res=await fetch(`${SUPA_URL}/functions/v1/entrevista`,{method:'POST',headers:{'Content-Type':'application/json','apikey':KEY},body:JSON.stringify({token:externalToken,...payload})});const data=await res.json().catch(()=>({error:'Resposta inválida'}));if(!res.ok)throw new Error(data.error||'Erro no formulário da entrevista');return data;}
async function externalStart(token){externalToken=token;externalData=null;ui.user=null;$('#app').innerHTML=`<div class="sign-page"><header class="sign-top"><div class="brand"><span class="mark">C</span><div><div class="brand-title">CAMPANELLA</div><div class="brand-sub">Ficha inicial</div></div></div>${themeToggleMarkup()}</header><main class="sign-main"><section class="sign-panel"><div class="busy-wheel" aria-hidden="true"></div><h2>Carregando ficha…</h2></section></main></div>`;try{externalData=await externalAPI({action:'lookup'});externalRender();}catch(error){const main=$('.sign-main');if(main)main.innerHTML=`<section class="sign-panel"><h2>Link indisponível</h2><p>${safe(error.message)}</p></section>`;}}
function externalSlotPicker(teacherId,previous=[],limit=0){
 const slots=(externalData?.slots||[]).filter(s=>s.teacher_id===teacherId);
 return weeklyPickerMarkup(slots,{name:'interview_slot',selected:previous,limit});
}
function externalRender(){
 const d=externalData,i=d.interview||{},teacher=i.teacher_id||d.interviewer?.id;
 const brand=$('.sign-top .brand-sub');if(brand)brand.textContent=d.school_name||'Ficha inicial';
 const isDuo=i.kind==='dupla'||(!i.kind&&(d.lead?.kind==='dupla'||!!d.lead?.student2_name));
 const student2Name=i.student2_name||d.lead?.student2_name||'';
 const guardianName=d.lead?.guardian_name||'';
 const currentMode=i.enrollment_mode||(i.package_id?'package':(i.lessons_count?'custom':'package'));
 const duoPackages=(d.packages||[]).filter(p=>p.kind==='dupla');
 const singlePackages=(d.packages||[]).filter(p=>p.kind!=='dupla');
 const poolPackages=isDuo?duoPackages:singlePackages;
 const p=poolPackages.find(x=>x.id===i.package_id)||poolPackages[0];

 $('.sign-main').innerHTML=`<div class="eyebrow">Entrevista pedagógica</div><h1>Ficha inicial</h1>
 <div class="sign-lead-hero">
  <div class="sign-lead-item"><span>Lead / Interessado</span><strong>${safe(d.lead.name)}</strong>${d.lead.phone?`<small>${safe(d.lead.phone)}</small>`:''}</div>
  <div class="sign-lead-item"><span>Professor entrevistador</span><strong>${safe(d.interviewer.name)}</strong><small>Responsável pelo preenchimento</small></div>
 </div>
 <section class="sign-panel"><form id="externalInterviewForm"><div class="form-grid">
 <label class="field wide"><span>Modalidade da aula</span><select name="kind" id="externalKind"><option value="individual" ${!isDuo?'selected':''}>Individual (1 aluno)</option><option value="dupla" ${isDuo?'selected':''}>Dupla (2 alunos no mesmo horário)</option></select></label>
 ${input('Nome do 1º aluno / lead','lead_name',d.lead?.name||'')}
 <div class="wide" id="externalStudent2Field" style="${isDuo?'':'display:none'}">
  ${input('Nome do 2º aluno da dupla','student2_name',student2Name,'text',false)}
 </div>
 <div class="wide">
  ${input('Nome do responsável legal (se houver menor)','guardian_name',guardianName,'text',false)}
 </div>
 <label class="field wide"><span>Formato do plano</span><select name="enrollment_mode" id="externalEnrollmentMode"><option value="package" ${currentMode==='package'?'selected':''}>Pacote cadastrado</option><option value="custom" ${currentMode==='custom'?'selected':''}>Pacote personalizado (saldo de aulas restantes)</option><option value="recurrence" ${currentMode==='recurrence'?'selected':''}>Recorrência até o fim do contrato</option></select></label>
 ${input('Curso','course',i.course||'Inglês')}
 <label class="field wide"><span>Professor responsável pelas aulas</span><select name="teacher_id" id="externalTeacher" required><option value="">Selecione</option>${options(d.teachers,teacher)}</select></label>
 <label class="field wide" id="externalPackageField" style="${currentMode==='package'?'':'display:none'}"><span>Pacote escolhido</span><select id="externalPackage" name="package_id">${weeksOrCustom()}${options(poolPackages,i.package_id||p?.id)}</select></label>
 ${input('Quantidade de aulas','lessons_count',i.lessons_count||p?.lessons_count||'','number')}
 ${input('Aulas por semana','weekly_frequency',i.weekly_frequency||p?.weekly_frequency||'1','number')}
 ${input('Data início','start_date',i.start_date||today(),'date')}
 ${input('Data de término do contrato','end_date',i.end_date||'','date')}
 <div class="wide interview-calendar-picker"><h3 class="form-section">Horários do professor</h3><div id="externalSlots">${externalSlotPicker(teacher,i.calendar_slot_ids||[],Number(i.weekly_frequency||p?.weekly_frequency||1))}</div><button type="button" class="btn mini light" id="externalPreviewBtn">Calcular datas das aulas</button><p class="muted" id="externalForecast" aria-live="polite"></p></div>
 ${input('Valor total R$','total_amount',i.total_amount??p?.default_total??'','number')}
 ${input('Parcelas','installments',i.installments||6,'number')}
 ${input('Valor da parcela R$','installment_amount',i.installment_amount||'','number')}
 ${input('Primeiro vencimento','first_due_date',i.first_due_date||today(),'date')}
 <label class="field"><span>Pagamento</span><select name="payment_method">${['Boleto','PIX','Transferência','Cartão'].map(x=>`<option ${x===i.payment_method?'selected':''}>${x}</option>`).join('')}</select></label>
 <label class="field wide"><span>Observações</span><textarea name="notes">${safe(i.notes||'')}</textarea></label></div><div class="form-footer"><button class="btn sign-button">Salvar ficha inicial</button></div></form></section>`;
 const f=$('#externalInterviewForm');
 applyEnrollmentModeUI(f,currentMode);
 updateInstallment(f);
 externalPreview().catch(()=>{});
}
let externalPreviewSerial=0;
async function externalPreview(){
 const f=$('#externalInterviewForm');if(!f)return;
 const serial=++externalPreviewSerial;
 const selected=[...f.querySelectorAll('input[name="interview_slot"]:checked')].map(x=>x.value);
 const mode=f.elements.enrollment_mode?.value||'package';
 const freq=Number(f.elements.weekly_frequency?.value||1),teacher=f.elements.teacher_id?.value;
 const output=$('#externalForecast');
 if(mode==='recurrence'){
  const endDateVal=f.elements.end_date?.value;
  if(!teacher||!selected.length||!endDateVal){
   if(output)output.textContent='Selecione o professor, os horários e informe a data de término.';
   return;
  }
  if(f.elements.weekly_frequency)f.elements.weekly_frequency.value=selected.length;
 }else{
  const count=Number(f.elements.lessons_count?.value);
  if(!teacher||!count||selected.length!==freq){
   if(output)output.textContent=`Selecione ${freq||'?'} horário(s) da grade para calcular as datas.`;
   return;
  }
 }
 if(output)output.textContent='Verificando recessos, feriados e disponibilidade...';
 try {
  const result=await externalAPI({action:'preview',teacher_id:teacher,slot_ids:selected,lessons_count:Number(f.elements.lessons_count?.value||0),weekly_frequency:mode==='recurrence'?selected.length:freq,start_date:f.elements.start_date.value,end_date:f.elements.end_date.value,enrollment_mode:mode});
  if(serial!==externalPreviewSerial)return;
  if(mode==='recurrence'&&result.total&&f.elements.lessons_count){
   f.elements.lessons_count.value=result.total;
  }
  if(mode!=='recurrence'&&!f.elements.end_date.dataset.manuallyEdited){
   f.elements.end_date.value=result.end_date;
  }
  if(output)output.textContent=`${result.total} aulas previstas · última aula em ${dateBR(result.end_date)}. Disponibilidade sujeita a confirmação na matrícula.`;
 } catch(error){if(serial===externalPreviewSerial&&output)output.textContent=error.message||String(error);}
}
async function externalSave(f){
 const d=formData(f);
 const isDuo=d.kind==='dupla';
 const student2Name=isDuo?(d.student2_name?.trim()||''):'';
 if(isDuo&&!student2Name)throw new Error('Informe o nome do 2º aluno para a ficha em dupla.');
 const mode=d.enrollment_mode||'package';
 const p=(externalData?.packages||[]).find(x=>x.id===d.package_id);
 const count=Number(d.lessons_count),freq=Number(d.weekly_frequency);
 if(mode!=='recurrence'&&(!Number.isInteger(count)||count<1||count>500))throw new Error('Quantidade e frequência inválidas.');
 if(!Number.isInteger(freq)||freq<1||freq>7)throw new Error('Quantidade e frequência inválidas.');
 const selected=[...f.querySelectorAll('input[name="interview_slot"]:checked')].map(x=>x.value);
 if(mode!=='recurrence'&&selected.length!==freq)throw new Error(`Selecione exatamente ${freq} horário(s) do professor responsável.`);
 if(mode==='recurrence'&&!selected.length)throw new Error('Selecione pelo menos um horário do professor responsável.');
 const total=Number(d.total_amount),part=Number(d.installment_amount),n=Number(d.installments);
 if(!Number.isFinite(total)||total<0||!Number.isFinite(part)||part<0||!Number.isInteger(n)||n<1||n>48)throw new Error('Confira o valor total e as parcelas.');
 const data={...d,kind:isDuo?'dupla':'individual',lead_name:d.lead_name?.trim()||externalData?.lead?.name,student2_name:isDuo?student2Name:null,guardian_name:d.guardian_name?.trim()||null,enrollment_mode:mode,package_id:(mode==='package'&&p)?p.id:null,teacher_id:d.teacher_id,slot_ids:selected,lessons_count:count,weekly_frequency:freq,total_amount:total,installments:n,installment_amount:part};
 await externalAPI({action:'save',payload:data});
 $('.sign-main').innerHTML='<section class="sign-panel"><h1>Ficha salva!</h1><p class="muted">As informações da entrevista foram registradas com sucesso.</p></section>';
}

function publicPortalStart(token){
 ui.user=null;
 return startStudentPortal(token,{supaUrl:SUPA_URL,anonKey:KEY,themeToggleMarkup});
}

let publicBudgetData=null;
function publicOrcamentoStart(token){
 ui.user=null;
 const data=decodeBudgetData(token);
 if(!data){
  $('#app').innerHTML=`<div class="sign-page"><header class="sign-top"><div class="brand"><span class="mark">C</span><div><div class="brand-title">CAMPANELLA</div><div class="brand-sub">Orçamento</div></div></div>${themeToggleMarkup()}</header><main class="sign-main"><section class="sign-panel"><h2>Orçamento indisponível</h2><p class="muted">O link do orçamento está inválido ou expirou. Solicite um novo link à escola.</p></section></main></div>`;
  return;
 }
 publicBudgetData=data;
 renderPublicOrcamento(data);
}

function renderPublicOrcamento(data){
 const schoolName=data.school_name||'Escola de Idiomas';
 const isDuo=!!data.is_duo;
 const studentNames=isDuo&&data.student2_name?`${data.lead_name} & ${data.student2_name}`:data.lead_name;
 const course=data.course||'Inglês';
 const total=Number(data.total_amount||0);
 const installments=Number(data.installments||1);
 const installmentAmount=Number(data.installment_amount||0);
 const schedule=data.preferred_schedule||'A combinar com a coordenação';
 const weeklyFreq=data.weekly_frequency||1;
 const lessonsCount=data.lessons_count;
 const teacher=data.teacher_name||'A definir';
 const method=data.payment_method||'Boleto / PIX';
 const notes=data.pedagogical_notes;
 const firstDue=data.first_due_date?dateBR(data.first_due_date):'No ato da matrícula';
 const validityText=data.start_date?(data.end_date?`${dateBR(data.start_date)} a ${dateBR(data.end_date)}`:`A partir de ${dateBR(data.start_date)}`):'A combinar';

 const cleanSchoolPhone=String(data.school_phone||'').replace(/\D/g,'');
 const schoolWaNumber=cleanSchoolPhone?(cleanSchoolPhone.startsWith('55')?cleanSchoolPhone:('55'+cleanSchoolPhone)):'';
 const waMsg=`Olá! Recebi o orçamento para as aulas de *${course}* (${studentNames}) e gostaria de tirar dúvidas / confirmar minha matrícula!`;
 const waLink=schoolWaNumber?`https://wa.me/${schoolWaNumber}?text=${encodeURIComponent(waMsg)}`:`https://wa.me/?text=${encodeURIComponent(waMsg)}`;

 $('#app').innerHTML=`<div class="sign-page">
  <header class="sign-top">
   <div class="brand">
    <span class="mark">${safe((schoolName[0]||'C').toUpperCase())}</span>
    <div>
     <div class="brand-title">${safe(schoolName.toUpperCase())}</div>
     <div class="brand-sub">Orçamento & Pré-matrícula</div>
    </div>
   </div>
   ${themeToggleMarkup()}
  </header>

  <main class="sign-main">
   <div class="eyebrow">Proposta Comercial & Pedagógica</div>
   <h1>Proposta de Aulas · ${safe(course)}</h1>
   <p class="leadline">
    Olá, <strong>${safe(studentNames)}</strong>! Preparamos esta proposta personalizada para suas aulas de <strong>${safe(course)}</strong>. Confira abaixo todas as informações pedagógicas, horários e condições de investimento.
   </p>

   <div class="sign-lead-hero">
    <div class="sign-lead-item">
     <span>Aluno(a) ${isDuo?'(Dupla)':''}</span>
     <strong>${safe(studentNames)}</strong>
     ${data.guardian_name?`<small>Responsável: ${safe(data.guardian_name)}</small>`:''}
    </div>
    <div class="sign-lead-item">
     <span>Curso / Programa</span>
     <strong>${safe(course)}</strong>
     <small>${isDuo?'Aulas em Dupla':'Aulas Individuais'}</small>
    </div>
    <div class="sign-lead-item">
     <span>Professor(a) das aulas</span>
     <strong>${safe(teacher)}</strong>
     <small>Responsável pedagógico</small>
    </div>
   </div>

   <section class="sign-panel">
    <div class="sign-step">Plano Pedagógico</div>
    <h2>Grade de Aulas & Carga Horária</h2>
    <p class="muted">Estrutura de encontros planejada para o seu ritmo de aprendizado.</p>

    <div class="detail-grid">
     <div class="detail-item">
      <span>Modalidade</span>
      <strong>${isDuo?'Dupla (2 alunos)':'Individual'}</strong>
     </div>
     ${lessonsCount?`
      <div class="detail-item">
       <span>Carga horária</span>
       <strong>${safe(lessonsCount)} aulas</strong>
      </div>
     `:''}
     <div class="detail-item">
      <span>Frequência semanal</span>
      <strong>${safe(weeklyFreq)}x por semana</strong>
     </div>
     <div class="detail-item">
      <span>Período previsto</span>
      <strong>${safe(validityText)}</strong>
     </div>
     <div class="detail-item" style="grid-column: 1 / -1;">
      <span>Horários combinados / Grade</span>
      <strong style="color:var(--primary);font-size:15px">${safe(schedule)}</strong>
     </div>
    </div>

    ${notes?`
     <div style="margin-top:16px;padding:14px;background:var(--bg-subtle);border-radius:var(--radius-md);border-left:3px solid var(--primary);">
      <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-secondary);display:block;margin-bottom:4px;">Observações Pedagógicas</span>
      <p style="margin:0;font-size:13px;line-height:1.5;color:var(--text-main);white-space:pre-wrap;">${safe(notes)}</p>
     </div>
    `:''}
   </section>

   <section class="sign-panel">
    <div class="sign-step">Condições Financeiras</div>
    <h2>Investimento & Formas de Pagamento</h2>
    <p class="muted">Condições especiais reservadas para este orçamento.</p>

    <div style="background:var(--primary-soft, rgba(22,109,89,0.06));border:1px solid rgba(22,109,89,0.2);border-radius:var(--radius-md);padding:20px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:16px;margin-bottom:18px;">
     <div>
      <span style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--primary);display:block;margin-bottom:4px;">Investimento Total</span>
      <div style="font-size:28px;font-weight:800;color:var(--primary);line-height:1.1;">R$ ${total.toFixed(2)}</div>
     </div>
     <div style="text-align:right;">
      <span style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--text-muted);display:block;margin-bottom:4px;">Parcelamento</span>
      <div style="font-size:20px;font-weight:800;color:var(--text-main);line-height:1.1;">${installments}x de R$ ${installmentAmount.toFixed(2)}</div>
     </div>
    </div>

    <div class="detail-grid">
     <div class="detail-item">
      <span>Forma de pagamento</span>
      <strong>${safe(method)}</strong>
     </div>
     <div class="detail-item">
      <span>1º Vencimento</span>
      <strong>${safe(firstDue)}</strong>
     </div>
     <div class="detail-item">
      <span>Número de parcelas</span>
      <strong>${safe(installments)} ${installments===1?'parcela única':'parcelas'}</strong>
     </div>
    </div>
   </section>

   <form id="budgetPreEnrollmentForm" novalidate>
    <section class="sign-panel">
     <div class="sign-step">Confirmação & Cadastro</div>
     <h2>Faça sua Pré-Matrícula</h2>
     <p class="muted">Preencha seus dados cadastrais abaixo para confirmar seu interesse nas aulas. A administração da escola elaborará o contrato a partir dessas informações.</p>

     ${isDuo?`
      <div class="sign-step" style="margin-top:20px;">Dados do Aluno 1</div>
      <div class="form-grid">
       ${input('Nome completo do 1º aluno','s1_full_name',data.lead_name||'')}
       ${input('CPF do 1º aluno','s1_cpf','','text',false)}
       ${input('E-mail do 1º aluno','s1_email',data.email||'','email',false)}
       ${input('Data de nascimento do 1º aluno','s1_birth_date','','date',false)}
       ${input('Telefone do 1º aluno','s1_phone',data.phone||'','tel',false)}
       ${input('CEP do 1º aluno','s1_cep','','text',false)}
       <div class="wide">${input('Endereço completo do 1º aluno','s1_address','','text',false)}</div>
      </div>

      <div class="sign-step" style="margin-top:24px;">Dados do Aluno 2</div>
      <div class="form-grid">
       ${input('Nome completo do 2º aluno','s2_full_name',data.student2_name||'')}
       ${input('CPF do 2º aluno','s2_cpf','','text',false)}
       ${input('E-mail do 2º aluno','s2_email','','email',false)}
       ${input('Data de nascimento do 2º aluno','s2_birth_date','','date',false)}
       ${input('Telefone do 2º aluno','s2_phone','','tel',false)}
       ${input('CEP do 2º aluno','s2_cep','','text',false)}
       <div class="wide">${input('Endereço completo do 2º aluno','s2_address','','text',false)}</div>
      </div>

      <h3 class="form-section" style="margin-top:24px;">Contratante e Assinatura</h3>
      <p class="muted">Defina quem assina o contrato com a escola:</p>
      <label class="field wide"><span>Quem assina o contrato</span>
       <select name="signer_student_index" id="budgetSignerSelect">
        <option value="1">Aluno 1 assina como contratante</option>
        <option value="2">Aluno 2 assina como contratante</option>
        <option value="guardian">Responsável legal externo (obrigatório se ambos forem menores de idade)</option>
       </select>
      </label>

      <div id="budgetGuardianSection" style="display:none;margin-top:16px;">
       <h3 class="form-section">Responsável Legal</h3>
       <p class="muted">Preencha os dados do responsável legal caso ambos os alunos sejam menores de idade.</p>
       <div class="form-grid">
        ${input('Nome do responsável legal','guardian_name',data.guardian_name||'','text',false)}
        ${input('Nascimento do responsável','guardian_birth_date','','date',false)}
        ${input('CPF do responsável','guardian_cpf','','text',false)}
        ${input('Telefone do responsável','guardian_phone','','tel',false)}
        ${input('E-mail do responsável','guardian_email','','email',false)}
        ${input('CEP do responsável','guardian_cep','','text',false)}
        <div class="wide">${input('Endereço do responsável','guardian_address','','text',false)}</div>
       </div>
      </div>
     `:`
      <div class="form-grid">
       ${input('Nome completo do aluno','full_name',data.lead_name||'')}
       ${input('CPF do aluno','cpf','','text',false)}
       ${input('E-mail do aluno','email',data.email||'','email',false)}
       ${input('Data de nascimento','birth_date','','date',false)}
       ${input('Telefone / WhatsApp','phone',data.phone||'','tel',false)}
       ${input('CEP','cep','','text',false)}
       <div class="wide">${input('Endereço completo','address','','text',false)}</div>
      </div>

      <label class="form-checkbox" style="display:flex;align-items:center;gap:8px;margin:16px 0;cursor:pointer;">
       <input type="checkbox" id="budgetMinorToggle" name="is_minor" ${data.guardian_name?'checked':''} style="cursor:pointer;">
       <span>O aluno é menor de 18 anos ou haverá um responsável legal</span>
      </label>

      <div id="budgetGuardianSection" style="${data.guardian_name?'':'display:none;'};margin-top:12px;">
       <h3 class="form-section">Responsável Legal</h3>
       <p class="muted">Os dados do responsável são necessários para emissão e assinatura do contrato.</p>
       <div class="form-grid">
        ${input('Nome completo do responsável','guardian_name',data.guardian_name||'','text',false)}
        ${input('Nascimento do responsável','guardian_birth_date','','date',false)}
        ${input('CPF do responsável','guardian_cpf','','text',false)}
        ${input('Telefone do responsável','guardian_phone','','tel',false)}
        ${input('E-mail do responsável','guardian_email','','email',false)}
        ${input('CEP do responsável','guardian_cep','','text',false)}
        <div class="wide">${input('Endereço completo do responsável','guardian_address','','text',false)}</div>
       </div>
      </div>
     `}

     <div id="budgetPreEnrollmentError" class="notice error-notice" style="display:none;background:#fde8e8;color:#9b1c1c;border:1px solid #f87171;padding:12px 16px;border-radius:8px;margin-top:16px;font-weight:600;"></div>

     <label class="form-checkbox" style="display:flex;align-items:flex-start;gap:10px;margin:20px 0 10px 0;cursor:pointer;">
      <input type="checkbox" name="agree_terms" required checked style="margin-top:3px;cursor:pointer;">
      <span><strong>Concordo com os termos do orçamento:</strong> Revisei as informações pedagógicas e de investimento e autorizo o envio dos dados para que a escola elabore o contrato a ser firmado.</span>
     </label>
     <p class="form-note">Seus dados serão enviados à escola. Nenhum pagamento é cobrado neste momento e nenhum contrato digital definitivo é assinado aqui.</p>

     <div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:20px;">
      <button class="btn sign-button" type="submit" style="flex:1;min-width:220px;padding:14px 24px;font-size:15px;font-weight:700;">Concluir Pré-Matrícula →</button>
      <a href="${waLink}" target="_blank" rel="noopener noreferrer" class="btn" style="background:#25D366;color:#ffffff;border:none;font-weight:700;padding:14px 20px;font-size:14px;border-radius:8px;display:inline-flex;align-items:center;gap:8px;text-decoration:none;">
       <span>Tirar dúvidas no WhatsApp</span>
      </a>
      <button type="button" class="btn ghost" onclick="window.print()" style="padding:14px 18px;font-size:13.5px;">
       <span>Imprimir / Salvar PDF</span>
      </button>
     </div>
    </section>
   </form>
  </main>
 </div>`;
}

async function completeBudgetPreEnrollment(f){
 const data=publicBudgetData;
 if(!data)throw new Error('Dados do orçamento indisponíveis.');
 const errBox=$('#budgetPreEnrollmentError');
 if(errBox){errBox.style.display='none';errBox.textContent='';}
 try{
  const d=formData(f);
  if(!f.elements.agree_terms?.checked)throw new Error('É necessário declarar que concorda com os termos para concluir a pré-matrícula.');

  let payload;
  if(data.is_duo){
   if(!d.s1_full_name?.trim())throw new Error('Informe o nome completo do 1º aluno.');
   if(!d.s2_full_name?.trim())throw new Error('Informe o nome completo do 2º aluno.');
   if(!cpfValid(d.s1_cpf))throw new Error('CPF do Aluno 1 inválido.');
   if(!cpfValid(d.s2_cpf))throw new Error('CPF do Aluno 2 inválido.');
   const s1={full_name:d.s1_full_name.trim(),cpf:onlyDigits(d.s1_cpf),email:d.s1_email?.trim()||'',birth_date:d.s1_birth_date||null,phone:onlyDigits(d.s1_phone),cep:onlyDigits(d.s1_cep),address:d.s1_address?.trim()||'',custom_fields:formDataExtras(f)};
   const s2={full_name:d.s2_full_name.trim(),cpf:onlyDigits(d.s2_cpf),email:d.s2_email?.trim()||'',birth_date:d.s2_birth_date||null,phone:onlyDigits(d.s2_phone),cep:onlyDigits(d.s2_cep),address:d.s2_address?.trim()||'',custom_fields:{}};
   const isGuardian=d.signer_student_index==='guardian';
   let signerIdx=isGuardian?1:Number(d.signer_student_index||1);
   if(![1,2].includes(signerIdx))signerIdx=1;
   if(isGuardian){
    if(!d.guardian_name?.trim())throw new Error('Informe o nome do responsável legal.');
    if(!cpfValid(d.guardian_cpf))throw new Error('CPF do responsável legal inválido.');
   }
   payload={
    student1:s1,
    student2:s2,
    signer_student_index:signerIdx,
    guardian_name:isGuardian?(d.guardian_name?.trim()||null):null,
    guardian_birth_date:isGuardian?d.guardian_birth_date:null,
    guardian_cpf:isGuardian?onlyDigits(d.guardian_cpf):null,
    guardian_phone:isGuardian?onlyDigits(d.guardian_phone):null,
    guardian_email:isGuardian?d.guardian_email?.trim():null,
    guardian_address:isGuardian?d.guardian_address?.trim():null,
    guardian_cep:isGuardian?onlyDigits(d.guardian_cep):null
   };
  }else{
   if(!d.full_name?.trim())throw new Error('Informe o nome completo do aluno.');
   if(!cpfValid(d.cpf))throw new Error('CPF do aluno inválido.');
   const isMinor=f.elements.is_minor?.checked||!!(d.guardian_name?.trim());
   if(isMinor){
    if(!d.guardian_name?.trim())throw new Error('Informe o nome do responsável legal.');
    if(!cpfValid(d.guardian_cpf))throw new Error('CPF do responsável inválido.');
   }
   payload={
    full_name:d.full_name.trim(),
    cpf:onlyDigits(d.cpf),
    email:d.email?.trim()||'',
    birth_date:d.birth_date||null,
    phone:onlyDigits(d.phone),
    cep:onlyDigits(d.cep),
    address:d.address?.trim()||'',
    guardian_name:isMinor?(d.guardian_name?.trim()||null):null,
    guardian_birth_date:isMinor?d.guardian_birth_date:null,
    guardian_cpf:isMinor?onlyDigits(d.guardian_cpf):null,
    guardian_phone:isMinor?onlyDigits(d.guardian_phone):null,
    guardian_email:isMinor?d.guardian_email?.trim():null,
    guardian_address:isMinor?d.guardian_address?.trim():null,
    guardian_cep:isMinor?onlyDigits(d.guardian_cep):null,
    custom_fields:formDataExtras(f)
   };
  }

  startBusy('Enviando sua pré-matrícula...');

  const termsPayload={
   package_name:data.course?`Aulas de ${data.course}`:'Pacote de Aulas',
   course:data.course||'Inglês',
   lessons_count:data.lessons_count||null,
   weekly_frequency:data.weekly_frequency||1,
   start_date:data.start_date||null,
   end_date:data.end_date||null,
   installment_amount:data.installment_amount||0,
   installments:data.installments||1,
   total_amount:data.total_amount||0,
   payment_method:data.payment_method||'Boleto / PIX',
   preferred_schedule:data.preferred_schedule||null,
   lesson_schedule:data.preferred_schedule||null,
   teacher_name:data.teacher_name||null,
   teacher_id:data.teacher_id||null,
   interview_id:data.interview_id||null,
   package_id:data.package_id||null,
   is_duo:!!data.is_duo,
   kind:data.is_duo?'dupla':(payload.guardian_name?'menor':'individual')
  };

  let result=null;
  // 1. PostgREST RPC submit_budget_pre_enrollment
  try{
   const {data:rpcRes,error:rpcErr}=await sb.rpc('submit_budget_pre_enrollment',{
    p_lead_id:data.lead_id,
    p_student:payload,
    p_terms:termsPayload
   });
   if(!rpcErr&&rpcRes?.pre_enrolled){
    result=rpcRes;
   }else if(rpcErr){
    console.warn('RPC submit_budget_pre_enrollment aviso:',rpcErr);
   }
  }catch(e){
   console.warn('RPC submit_budget_pre_enrollment falhou:',e);
  }

  // 2. Edge Function matricula-v5 action: 'submit_budget'
  if(!result){
   try{
    const resp=await fetch(`${SUPA_URL}/functions/v1/matricula-v5`,{
     method:'POST',
     headers:{'Content-Type':'application/json','apikey':KEY},
     body:JSON.stringify({
      action:'submit_budget',
      lead_id:data.lead_id,
      student:payload,
      terms:termsPayload
     })
    });
    const json=await resp.json().catch(()=>({}));
    if(resp.ok&&json.pre_enrolled){
     result=json;
    }
   }catch(e){
    console.warn('Edge function submit_budget aviso:',e);
   }
  }

  // 3. Fallback administrativo (sessão ativa)
  if(!result){
   const {data:{session}}=await sb.auth.getSession().catch(()=>({data:{session:null}}));
   if(session&&data.lead_id){
    await sb.from('leads').update({
     name:data.is_duo?payload.student1?.full_name:payload.full_name,
     student2_name:data.is_duo?payload.student2?.full_name:null,
     guardian_name:payload.guardian_name||null,
     phone:data.is_duo?payload.student1?.phone:payload.phone,
     email:data.is_duo?payload.student1?.email:payload.email,
     crm_stage:'pre_matricula_feita',
     updated_at:new Date().toISOString()
    }).eq('id',data.lead_id);

    const {data:c}=await sb.from('contracts')
     .select('id')
     .eq('lead_id',data.lead_id)
     .in('status',['draft','sent','pre_enrolled'])
     .order('created_at',{ascending:false})
     .limit(1)
     .maybeSingle();

    if(c){
     await sb.from('contracts').update({
      student_snapshot:payload,
      status:'pre_enrolled',
      terms:termsPayload,
      kind:termsPayload.kind,
      token_hash:null,
      token_expires_at:null,
      updated_at:new Date().toISOString()
     }).eq('id',c.id);
     result={ok:true,pre_enrolled:true,contract_id:c.id};
    }else{
     const {data:inserted}=await sb.from('contracts').insert({
      school_id:data.school_id,
      lead_id:data.lead_id,
      interview_id:data.interview_id||null,
      kind:termsPayload.kind,
      status:'pre_enrolled',
      terms:termsPayload,
      template_html:'<div class="preexisting-contract-doc"><h2>Contrato de Prestação de Serviços Educacionais</h2><p>Contrato em elaboração pela escola a partir da pré-matrícula aceita pelo aluno.</p></div>',
      template_version:'budget-pre-enrollment-v1',
      student_snapshot:payload
     }).select('id').single();
     if(inserted)result={ok:true,pre_enrolled:true,contract_id:inserted.id};
    }
   }
  }

  if(!result?.pre_enrolled){
   throw new Error('Não foi possível registrar a pré-matrícula no servidor. Por favor, tente novamente ou entre em contato diretamente pelo WhatsApp.');
  }

  history.replaceState({},'',location.pathname+'#pre-matricula-concluida');
  const schoolName=data.school_name||'Escola de Idiomas';
  const cleanSchoolPhone=String(data.school_phone||'').replace(/\D/g,'');
  const schoolWaNumber=cleanSchoolPhone?(cleanSchoolPhone.startsWith('55')?cleanSchoolPhone:('55'+cleanSchoolPhone)):'';
  const studentNames=data.is_duo&&data.student2_name?`${data.lead_name} & ${data.student2_name}`:data.lead_name;
  const course=data.course||'Inglês';
  const successWaMsg=`Olá! Acabei de concluir minha pré-matrícula para as aulas de *${course}* (${studentNames}) através do link do orçamento!`;
  const successWaLink=schoolWaNumber?`https://wa.me/${schoolWaNumber}?text=${encodeURIComponent(successWaMsg)}`:`https://wa.me/?text=${encodeURIComponent(successWaMsg)}`;

  $('#app').innerHTML=`<div class="sign-page">
   <header class="sign-top">
    <div class="brand">
     <span class="mark">${safe((schoolName[0]||'C').toUpperCase())}</span>
     <div>
      <div class="brand-title">${safe(schoolName.toUpperCase())}</div>
      <div class="brand-sub">Pré-matrícula confirmada</div>
     </div>
    </div>
    ${themeToggleMarkup()}
   </header>
   <main class="sign-main">
    <section class="sign-panel sign-success-card">
     <div class="sign-success-icon" aria-hidden="true">✓</div>
     <div class="eyebrow">Cadastro recebido com sucesso</div>
     <h1>Pré-matrícula concluída!</h1>
     <p class="leadline">
      Olá, <strong>${safe(studentNames)}</strong>! Seus dados cadastrais foram enviados com sucesso à administração da <strong>${safe(schoolName)}</strong>.
     </p>
     <div class="notice">
      Nenhum valor foi debitado nesta etapa. A escola entrará em contato para os próximos passos e disponibilização do contrato formal de prestação de serviços.
     </div>
     <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:12px;margin-top:24px;">
      <a href="${successWaLink}" target="_blank" rel="noopener noreferrer" class="btn" style="background:#25D366;color:#ffffff;border:none;font-weight:700;padding:12px 24px;font-size:14px;border-radius:8px;display:inline-flex;align-items:center;gap:8px;text-decoration:none;box-shadow:0 2px 8px rgba(37,211,102,0.25);">
       <span>Avisar a escola no WhatsApp</span>
      </a>
      <button type="button" class="btn ghost" onclick="window.print()" style="padding:12px 20px;font-size:13.5px;">
       <span>Imprimir comprovante da proposta</span>
      </button>
     </div>
    </section>
   </main>
  </div>`;
 }catch(err){
  const msg=err.message||String(err);
  if(errBox){errBox.style.display='block';errBox.textContent=msg;errBox.scrollIntoView({behavior:'smooth',block:'center'});}
  throw err;
 }
}

let publicToken='',publicData=null;
async function publicAPI(body){
 let fetchError=null;
 try{
  const response=await fetch(`${SUPA_URL}/functions/v1/matricula-v5`,{
   method:'POST',
   headers:{'Content-Type':'application/json','apikey':KEY},
   body:JSON.stringify({token:publicToken,...body})
  });
  const json=await response.json().catch(()=>({error:'Resposta inválida do servidor'}));
  if(!response.ok)throw new Error(json.error||'Serviço indisponível');
  return json;
 }catch(err){
  fetchError=err;
 }

 try{
  const {data:{session}}=await sb.auth.getSession().catch(()=>({data:{session:null}}));
  if(session){
   const tokenHash=await sha256(publicToken);
   const now=new Date().toISOString();
   const {data:c}=await sb.from('contracts')
    .select('id,school_id,lead_id,kind,status,student_id,student2_id,terms,template_html,student_snapshot,token_expires_at')
    .eq('token_hash',tokenHash)
    .eq('status','sent')
    .gt('token_expires_at',now)
    .maybeSingle();
   if(c){
    if(body.action==='lookup'){
     const [{data:lead},{data:school},{data:student1},{data:student2}]=await Promise.all([
      c.lead_id?sb.from('leads').select('name,guardian_name,student2_name,kind').eq('school_id',c.school_id).eq('id',c.lead_id).maybeSingle():Promise.resolve({data:null}),
      sb.from('schools').select('name').eq('id',c.school_id).maybeSingle(),
      c.student_id?sb.from('students').select('full_name,cpf,email,birth_date,phone,address,cep,guardian_name,guardian_birth_date,guardian_cpf,guardian_phone,guardian_email,guardian_address,guardian_cep').eq('school_id',c.school_id).eq('id',c.student_id).maybeSingle():Promise.resolve({data:null}),
      c.student2_id?sb.from('students').select('full_name,cpf,email,birth_date,phone,address,cep,guardian_name,guardian_birth_date,guardian_cpf,guardian_phone,guardian_email,guardian_address,guardian_cep').eq('school_id',c.school_id).eq('id',c.student2_id).maybeSingle():Promise.resolve({data:null})
     ]);
     const leadStudent1Name=lead?.name||'';
     const leadStudent2Name=lead?.student2_name||c.terms?.student2_name||'';
     let existingDuo;
     if(c.kind==='dupla'){
      const s1=c.student_snapshot?.student1||student1||(leadStudent1Name?{full_name:leadStudent1Name}:null);
      const s2=c.student_snapshot?.student2||student2||(leadStudent2Name?{full_name:leadStudent2Name}:null);
      existingDuo={student1:s1,student2:s2,signer_student_index:c.signer_student_index||c.terms?.signer_student_index||1};
     }else{
      existingDuo=c.student_snapshot||student1||(leadStudent1Name?{full_name:leadStudent1Name}:null);
     }
     return {
      kind:c.kind,
      school_name:school?.name||'Escola',
      terms:{
       package_name:c.terms?.package_name,
       course:c.terms?.course,
       lessons_count:c.terms?.lessons_count,
       weekly_frequency:c.terms?.weekly_frequency,
       start_date:c.terms?.start_date,
       end_date:c.terms?.end_date,
       installment_amount:c.terms?.installment_amount,
       installments:c.terms?.installments,
       total_amount:c.terms?.total_amount,
       lesson_schedule:c.terms?.lesson_schedule,
       signer_student_index:c.signer_student_index||c.terms?.signer_student_index||1,
       custom_field_schema:(c.terms?.custom_field_schema||[]).filter(f=>f.who==='aluno')
      },
      lead:{name:lead?.name||'',guardian_name:lead?.guardian_name||'',student2_name:lead?.student2_name||'',kind:lead?.kind||c.kind},
      existing:existingDuo
     };
    }else if(body.action==='submit'){
     const isPreexisting=!!(c.terms?.is_preexisting_contract||c.template_version==='preexisting');
     const {error:rpcErr}=await sb.rpc('admin_complete_pre_enrollment',{p_contract_id:c.id,p_student:body.student});
     if(rpcErr)throw rpcErr;
     if(isPreexisting){
      try{await sb.rpc('activate_preexisting_contract',{p_contract_id:c.id});}catch(_){}
     }
     return {ok:true,pre_enrolled:true,signed:isPreexisting,message:isPreexisting?'Matrícula preexistente ativada com sucesso.':'Pré-matrícula recebida. A escola entrará em contato sobre o contrato.'};
    }
   }
  }
 }catch(fallbackErr){
  console.warn('Fallback admin pre-matricula:',fallbackErr);
 }

 if(fetchError?.message==='Failed to fetch'||fetchError?.name==='TypeError'){
  if(location.port&&location.port!=='8000'){
   throw new Error(`Falha de conexão com o servidor de pré-matrícula (Failed to fetch). No ambiente local, utilize a porta 8000 (http://127.0.0.1:8000) ou faça o deploy da edge function matricula-v5 no Supabase.`);
  }
  throw new Error('Não foi possível conectar ao servidor de pré-matrícula. Verifique sua conexão à internet ou realize o deploy da função matricula-v5 no Supabase.');
 }
 throw fetchError;
}
async function publicStart(token){
 publicToken=token;ui.user=null;
 $('#app').innerHTML=`<div class="sign-page"><header class="sign-top"><div class="brand"><span class="mark">C</span><div><div class="brand-title">CAMPANELLA</div><div class="brand-sub">Pré-matrícula</div></div></div>${themeToggleMarkup()}</header><main class="sign-main"><section class="sign-panel"><div class="busy-wheel" aria-hidden="true"></div><h2>Carregando pré-matrícula…</h2></section></main></div>`;
 try{publicData=await publicAPI({action:'lookup'});renderPublic();}
 catch(error){const main=$('.sign-main');if(main)main.innerHTML=`<section class="sign-panel"><h2>Link indisponível</h2><p>${safe(error.message)}</p></section>`;}
}
function renderPublic(){
 const d=publicData,t=d.terms,e=d.existing||{},isDuo=d.kind==='dupla',minor=d.kind==='menor';
 const brand=$('.sign-top .brand-sub');if(brand)brand.textContent=d.school_name||'Pré-matrícula';
 const read=(obj,key,fallback='')=>obj?.[key]??fallback;
 if(isDuo){
  const s1=e.student1||e||{},s2=e.student2||{};
  $('.sign-main').innerHTML=`<div class="eyebrow">Pré-matrícula · Matrícula em Dupla (2 alunos)</div><h1>Vamos registrar os dados da dupla.</h1><p class="leadline">Este cadastro não é uma assinatura e não inclui contrato. Depois, a escola preparará o documento para assinatura presencial ou por outro meio combinado.</p>
  <section class="sign-panel"><div class="sign-step">Etapa 1 de 2</div><h2>Confira as informações do curso</h2><div class="detail-grid" style="margin-top:18px"><div class="detail-item"><span>Pacote</span><strong>${safe(t.package_name)}</strong></div><div class="detail-item"><span>Aulas</span><strong>${safe(t.lessons_count)} · ${safe(t.weekly_frequency)}x/semana</strong></div><div class="detail-item"><span>Valor total</span><strong>${money(t.total_amount)}</strong></div><div class="detail-item"><span>Início previsto</span><strong>${dateBR(t.start_date)}</strong></div><div class="detail-item"><span>Término previsto</span><strong>${dateBR(t.end_date)}</strong></div><div class="detail-item"><span>Pagamento</span><strong>${safe(t.installments)}x de ${money(t.installment_amount)}</strong></div></div><div class="notice">Se algum dado estiver incorreto, avise à escola antes de enviar suas informações.</div></section>
  <form id="preEnrollmentForm" novalidate><section class="sign-panel"><div class="sign-step">Etapa 2 de 2</div><h2>Dados do Aluno 1</h2><p class="muted">Informe os dados pessoais do primeiro aluno.</p>
  <div class="form-grid">${input('Nome completo do 1º aluno','s1_full_name',read(s1,'full_name',d.lead?.name))}${input('CPF do 1º aluno','s1_cpf',read(s1,'cpf'),'text',false)}${input('E-mail do 1º aluno','s1_email',read(s1,'email'),'email',false)}${input('Data de nascimento do 1º aluno','s1_birth_date',read(s1,'birth_date'),'date',false)}${input('Telefone do 1º aluno','s1_phone',read(s1,'phone'),'tel',false)}${input('CEP do 1º aluno','s1_cep',read(s1,'cep'),'text',false)}<div class="wide">${input('Endereço completo do 1º aluno','s1_address',read(s1,'address'),'text',false)}</div></div>
  <h3 class="form-section">Dados do Aluno 2</h3><p class="muted">Informe os dados pessoais do segundo aluno da dupla.</p>
  <div class="form-grid">${input('Nome completo do 2º aluno','s2_full_name',read(s2,'full_name',d.lead?.student2_name||d.terms?.student2_name))}${input('CPF do 2º aluno','s2_cpf',read(s2,'cpf'),'text',false)}${input('E-mail do 2º aluno','s2_email',read(s2,'email'),'email',false)}${input('Data de nascimento do 2º aluno','s2_birth_date',read(s2,'birth_date'),'date',false)}${input('Telefone do 2º aluno','s2_phone',read(s2,'phone'),'tel',false)}${input('CEP do 2º aluno','s2_cep',read(s2,'cep'),'text',false)}<div class="wide">${input('Endereço completo do 2º aluno','s2_address',read(s2,'address'),'text',false)}</div></div>
  <h3 class="form-section">Contratante e Assinatura</h3><p class="muted">Defina quem assina o contrato com a escola:</p>
  <label class="field wide"><span>Quem assina o contrato</span><select name="signer_student_index" id="preSignerSelect"><option value="1">Aluno 1 assina como contratante</option><option value="2">Aluno 2 assina como contratante</option><option value="guardian">Responsável legal externo (obrigatório se ambos forem menores de idade)</option></select></label>
  <div id="preGuardianSection" style="display:none"><h3 class="form-section">Responsável Legal</h3><p class="muted">Preencha os dados do responsável legal caso ambos os alunos sejam menores de idade.</p><div class="form-grid">${input('Nome do responsável legal','guardian_name',read(s1,'guardian_name',d.lead?.guardian_name),'text',false)}${input('Nascimento do responsável','guardian_birth_date',read(s1,'guardian_birth_date'),'date',false)}${input('CPF do responsável','guardian_cpf',read(s1,'guardian_cpf'),'text',false)}${input('Telefone do responsável','guardian_phone',read(s1,'guardian_phone'),'tel',false)}${input('E-mail do responsável','guardian_email',read(s1,'guardian_email'),'email',false)}${input('CEP do responsável','guardian_cep',read(s1,'guardian_cep'),'text',false)}<div class="wide">${input('Endereço do responsável','guardian_address',read(s1,'guardian_address'),'text',false)}</div></div></div>
  ${(t.custom_field_schema||[]).length?`<h3 class="form-section">Informações adicionais</h3><div class="form-grid">${t.custom_field_schema.map(x=>input(safe(x.label),'extra_'+x.key,s1.custom_fields?.[x.key]||'','text',false)).join('')}</div>`:''}
  <div id="preEnrollmentError" class="notice error-notice" style="display:none;background:#fde8e8;color:#9b1c1c;border:1px solid #f87171;padding:12px 16px;border-radius:8px;margin-top:14px;font-weight:600;"></div>
  <label class="form-checkbox" style="display:flex;align-items:flex-start;gap:10px;margin:18px 0;cursor:pointer;"><input type="checkbox" name="agree_terms" required checked style="margin-top:3px;cursor:pointer;"><span><strong>Concordo com os termos do curso:</strong> Revisei as informações do plano (aulas, valores e datas) e autorizo o envio dos dados para que a escola elabore o contrato a ser assinado.</span></label><p class="form-note">Seus dados serão enviados à administração da escola para elaboração do contrato. Nenhuma assinatura é realizada aqui.</p><button class="btn sign-button" type="submit">Concluir pré-matrícula →</button></section></form>`;
  return;
 }
 const readSingle=(key,fallback='')=>e[key]??fallback;
 $('.sign-main').innerHTML=`<div class="eyebrow">Pré-matrícula · ${minor?'Aluno menor de idade':'Aluno maior de idade'}</div><h1>Vamos registrar seus dados.</h1><p class="leadline">Este cadastro não é uma assinatura e não inclui contrato. Depois, a escola preparará o documento para assinatura presencial ou por outro meio combinado.</p>
 <section class="sign-panel"><div class="sign-step">Etapa 1 de 2</div><h2>Confira as informações do curso</h2><div class="detail-grid" style="margin-top:18px"><div class="detail-item"><span>Pacote</span><strong>${safe(t.package_name)}</strong></div><div class="detail-item"><span>Aulas</span><strong>${safe(t.lessons_count)} · ${safe(t.weekly_frequency)}x/semana</strong></div><div class="detail-item"><span>Valor total</span><strong>${money(t.total_amount)}</strong></div><div class="detail-item"><span>Início previsto</span><strong>${dateBR(t.start_date)}</strong></div><div class="detail-item"><span>Término previsto</span><strong>${dateBR(t.end_date)}</strong></div><div class="detail-item"><span>Pagamento</span><strong>${safe(t.installments)}x de ${money(t.installment_amount)}</strong></div></div><div class="notice">Se algum dado estiver incorreto, avise à escola antes de enviar suas informações.</div></section>
 <form id="preEnrollmentForm" novalidate><section class="sign-panel"><div class="sign-step">Etapa 2 de 2</div><h2>Seus dados pessoais</h2><p class="muted">Informe os dados necessários para que a escola prepare o documento.</p><div class="form-grid">${input('Nome completo do aluno','full_name',readSingle('full_name',d.lead.name))}${input('CPF do aluno','cpf',readSingle('cpf'),'text',false)}${input('E-mail do aluno','email',readSingle('email'),'email',false)}${input('Data de nascimento','birth_date',readSingle('birth_date'),'date',false)}${minor?'':`${input('Telefone','phone',readSingle('phone'),'tel',false)}${input('CEP','cep',readSingle('cep'),'text',false)}<div class="wide">${input('Endereço completo','address',readSingle('address'),'text',false)}</div>`}</div>
 ${minor?`<h3 class="form-section">Responsável legal</h3><p class="muted">Os dados do responsável são necessários porque o aluno é menor de idade.</p><div class="form-grid">${input('Nome completo do responsável','guardian_name',readSingle('guardian_name',d.lead.guardian_name))}${input('Nascimento do responsável','guardian_birth_date',readSingle('guardian_birth_date'),'date',false)}${input('CPF do responsável','guardian_cpf',readSingle('guardian_cpf'),'text',false)}${input('Telefone do responsável','guardian_phone',readSingle('guardian_phone'),'tel',false)}${input('E-mail do responsável','guardian_email',readSingle('guardian_email'),'email',false)}${input('CEP do responsável','guardian_cep',readSingle('guardian_cep'),'text',false)}<div class="wide">${input('Endereço completo do responsável','guardian_address',readSingle('guardian_address'),'text',false)}</div></div>`:''}
 ${(t.custom_field_schema||[]).length?`<h3 class="form-section">Informações adicionais</h3><div class="form-grid">${t.custom_field_schema.map(x=>input(safe(x.label),'extra_'+x.key,e.custom_fields?.[x.key]||'','text',false)).join('')}</div>`:''}
 <div id="preEnrollmentError" class="notice error-notice" style="display:none;background:#fde8e8;color:#9b1c1c;border:1px solid #f87171;padding:12px 16px;border-radius:8px;margin-top:14px;font-weight:600;"></div>
 <label class="form-checkbox" style="display:flex;align-items:flex-start;gap:10px;margin:18px 0;cursor:pointer;"><input type="checkbox" name="agree_terms" required checked style="margin-top:3px;cursor:pointer;"><span><strong>Concordo com os termos do curso:</strong> Revisei as informações do plano (aulas, valores e datas) e autorizo o envio dos dados para que a escola elabore o contrato a ser assinado.</span></label><p class="form-note">Seus dados serão enviados à administração da escola para elaboração do contrato. Nenhuma assinatura é realizada aqui.</p><button class="btn sign-button" type="submit">Concluir pré-matrícula →</button></section></form>`;
}
async function completePreEnrollment(f){
 const errBox=$('#preEnrollmentError');
 if(errBox){errBox.style.display='none';errBox.textContent='';}
 try{
  const d=formData(f);
  if(!f.elements.agree_terms?.checked)throw new Error('É necessário declarar que concorda com os termos para concluir a pré-matrícula.');
  if(publicData.kind==='dupla'){
   if(!d.s1_full_name?.trim())throw new Error('Informe o nome do 1º aluno.');
   if(!d.s2_full_name?.trim())throw new Error('Informe o nome do 2º aluno.');
   const isGuardian=d.signer_student_index==='guardian';
   if(d.s1_cpf&&!cpfValid(d.s1_cpf))throw new Error('CPF do Aluno 1 inválido.');
   if(d.s2_cpf&&!cpfValid(d.s2_cpf))throw new Error('CPF do Aluno 2 inválido.');
   if(!isGuardian&&d.signer_student_index==='1'&&!cpfValid(d.s1_cpf))throw new Error('CPF do Aluno 1 (contratante) inválido.');
   if(!isGuardian&&d.signer_student_index==='2'&&!cpfValid(d.s2_cpf))throw new Error('CPF do Aluno 2 (contratante) inválido.');
   const s1={full_name:d.s1_full_name.trim(),cpf:onlyDigits(d.s1_cpf),email:d.s1_email?.trim()||'',birth_date:d.s1_birth_date||null,phone:normalizeStudentPhone(d.s1_phone)||'',cep:onlyDigits(d.s1_cep),address:d.s1_address?.trim()||'',custom_fields:formDataExtras(f)};
   const s2={full_name:d.s2_full_name.trim(),cpf:onlyDigits(d.s2_cpf),email:d.s2_email?.trim()||'',birth_date:d.s2_birth_date||null,phone:normalizeStudentPhone(d.s2_phone)||'',cep:onlyDigits(d.s2_cep),address:d.s2_address?.trim()||'',custom_fields:{}};
   let signerIdx=isGuardian?1:Number(d.signer_student_index||1);
   if(![1,2].includes(signerIdx))signerIdx=1;
   if(isGuardian){
    if(!d.guardian_name?.trim())throw new Error('Informe o nome do responsável legal.');
    if(!cpfValid(d.guardian_cpf))throw new Error('CPF do responsável legal inválido.');
   }
   startBusy('Enviando pré-matrícula...');
   const payload={
    student1:s1,
    student2:s2,
    signer_student_index:signerIdx,
    guardian_name:isGuardian?(d.guardian_name?.trim()||null):null,
    guardian_birth_date:isGuardian?(d.guardian_birth_date||null):null,
    guardian_cpf:isGuardian?onlyDigits(d.guardian_cpf):null,
    guardian_phone:isGuardian?(normalizeStudentPhone(d.guardian_phone)||null):null,
    guardian_email:isGuardian?d.guardian_email?.trim():null,
    guardian_address:isGuardian?d.guardian_address?.trim():null,
    guardian_cep:isGuardian?onlyDigits(d.guardian_cep):null
   };
   const result=await publicAPI({action:'submit',student:payload});
   if(!result.pre_enrolled)throw new Error('Não foi possível confirmar o cadastro.');
   history.replaceState({},'',location.pathname+'#pre-matricula-concluida');
   $('#app').innerHTML=`<div class="sign-page"><header class="sign-top"><div class="brand"><span class="mark">C</span><div><div class="brand-title">CAMPANELLA</div><div class="brand-sub">Pré-matrícula</div></div></div>${themeToggleMarkup()}</header><main class="sign-main"><section class="sign-panel sign-success-card"><div class="sign-success-icon" aria-hidden="true">✓</div><div class="eyebrow">Cadastro recebido</div><h1>Pré-matrícula concluída!</h1><p class="leadline">Os dados da dupla foram enviados à escola. A administração preparará o contrato e combinará com vocês a assinatura por outro meio.</p><div class="notice">Nenhum contrato foi assinado nesta etapa. Aguarde as orientações da escola.</div></section></main></div>`;
   return;
  }
  if(!d.full_name?.trim())throw new Error('Informe o nome completo do aluno.');
  if(publicData.kind==='menor'){
   if(d.cpf&&!cpfValid(d.cpf))throw new Error('CPF do aluno inválido.');
   if(!d.guardian_name?.trim())throw new Error('Informe o nome do responsável legal.');
   if(!cpfValid(d.guardian_cpf))throw new Error('CPF do responsável inválido.');
  }else{
   if(!cpfValid(d.cpf))throw new Error('CPF do aluno inválido.');
  }
  startBusy('Enviando sua pré-matrícula...');
  const student={...d,custom_fields:formDataExtras(f)};
  const result=await publicAPI({action:'submit',student});
  if(!result.pre_enrolled)throw new Error('Não foi possível confirmar o cadastro.');
  history.replaceState({},'',location.pathname+'#pre-matricula-concluida');
  $('#app').innerHTML=`<div class="sign-page"><header class="sign-top"><div class="brand"><span class="mark">C</span><div><div class="brand-title">CAMPANELLA</div><div class="brand-sub">Pré-matrícula</div></div></div>${themeToggleMarkup()}</header><main class="sign-main"><section class="sign-panel sign-success-card"><div class="sign-success-icon" aria-hidden="true">✓</div><div class="eyebrow">Cadastro recebido</div><h1>Pré-matrícula concluída!</h1><p class="leadline">Seus dados foram enviados à escola. A administração preparará o contrato e combinará com você a assinatura por outro meio.</p><div class="notice">Nenhum contrato foi assinado nesta etapa. Aguarde as orientações da escola.</div></section></main></div>`;
 }catch(err){
  const msg=err.message||String(err);
  if(errBox){errBox.style.display='block';errBox.textContent=msg;errBox.scrollIntoView({behavior:'smooth',block:'center'});}
  throw err;
 }
}
window.addEventListener('hashchange',async()=>{
 if(location.hash.includes('access_token=')||location.hash.includes('error='))return;
 if(location.hash.startsWith('#portal/')||location.hash.startsWith('#assinar/')||location.hash.startsWith('#pre-matricula/')||location.hash.startsWith('#entrevista/')||location.hash.startsWith('#orcamento/')||location.hash.startsWith('#professor/')||location.hash.startsWith('#admin/')){location.reload();return;}
 if(ui.user&&ui.role==='admin'&&location.hash.startsWith('#/')){
  const prevPage=ui.page,prevStudent=ui.studentId,prevProfileTab=calendar.getProfileTab?.();
  applyPanelRouteFromHash();
  const nextProfileTab=calendar.getProfileTab?.();
  if(ui.page!==prevPage||ui.studentId!==prevStudent||nextProfileTab!==prevProfileTab||(ui.page==='calendar'&&location.hash.includes('aluno='))){
   ensureActiveNavGroupOpen();
   if(ui.page==='student-profile'&&ui.studentId&&ui.studentId!==prevStudent){
    const targetId=ui.studentId;
    render();
    try{
     await calendar.openStudent(targetId,false);
    }catch(err){
     console.warn('Falha ao carregar perfil do aluno via hash:',err);
    }
    if(ui.page==='student-profile'&&ui.studentId===targetId)render();
    return;
   }
   render();
  }
 }
});
if(!IS_PUBLIC_PORTAL){
 sb.auth.onAuthStateChange((event)=>{
  if(event==='PASSWORD_RECOVERY'){
   history.replaceState({},'',location.pathname+'?recuperar=1');
   ui.user=null;
   $('#app').innerHTML=newPasswordPage();
  }
 });
}
initialize().catch(errors);
if(typeof window!=='undefined'){
 window.campanellaTest={db,ui,sb,save,refresh,initialize,lookup,manualContractHTML,contractPdfBase64,downloadManualContract,render,closeModal,studentDetail,studentForm,exportStudentsCSV,manualEnrollmentForm,calendar,crm,isBusy:()=>appBusy};
}

