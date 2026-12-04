import {weeklyPickerMarkup,updateWeeklyPickerIndicators} from './calendar-week-picker.js?v=8.9.7';
import {createCalendarV9} from './calendar-v9.js?v=8.9.7';
import {createClassReport} from './class-report.js?v=8.9.7';
import {createStudentPortalTeamController} from './student-portal.js?v=8.9.7';
// Campanella V6.4 - agenda escolar e docente. Nao depende de AssinAPI / Drive.
// A autorizacao, a validacao de sobreposicoes e a mudanca de estado acontecem nas RPCs SQL.
export function createCalendar({sb,ui,db,safe,dateBR,today,showModal,closeModal,toast,refresh,render,initialize,authWrap,lookup,canAdmin,iconSvg,openLead}){
 let v9;
 const classReport = createClassReport({sb,ui,db,safe,safeAttr:(x)=>x==null?'':String(x).replace(/"/g,'&quot;'),dateBR,today,showModal,closeModal,toast,refresh,render,canAdmin,iconSvg});
 const studentPortal = createStudentPortalTeamController({sb,showModal,toast,school:()=>ui.schoolId});
 const weekNames=['Domingo','Segunda','Terça','Quarta','Quinta','Sexta','Sábado'];
 const shortDays=['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
 let state={selected:today(),mode:'week',teacher:'all',slotsTeacher:null,snapshot:null,loading:false,inviteToken:null,page:'agenda',settingsTab:'profile',profileMainTab:'sobre',profileReportSubtab:'diary',profileCalTab:'year',studentId:null,studentProfile:null,studentReports:[],highlightedBlockId:null,rescheduleLesson:null,rescheduleDate:null,rescheduleSnapshot:null,rescheduleChoice:null,rescheduleNote:''};
 const call=async (method,params={})=>{const {data,error}=await sb.rpc(method,params);if(error)throw error;return data;};
 const iso=(d)=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
 const parse=(s)=>new Date((s||today())+'T12:00:00');
 const shift=(s,n)=>{const d=parse(s);d.setDate(d.getDate()+n);return iso(d);};
 const monthShift=(s,n)=>{const d=parse(s);d.setDate(1);d.setMonth(d.getMonth()+n);return iso(d);};
 const monthLabel=(s)=>parse(s).toLocaleDateString('pt-BR',{month:'long',year:'numeric'});
 const teacherMode=()=>ui.role==='teacher';
 const school=()=>ui.schoolId;
 const selectedTeacher=()=>{
  if(teacherMode())return ui.teacherId;
  const active=(state.snapshot?.teachers||[]).filter(t=>t.active!==false);
  if(state.page==='slots'){
   if(state.slotsTeacher&&(!active.length||active.some(t=>t.id===state.slotsTeacher)))return state.slotsTeacher;
   if(state.teacher&&state.teacher!=='all'&&(!active.length||active.some(t=>t.id===state.teacher)))return state.teacher;
   return active.length?active[0].id:null;
  }
  if(state.teacher&&state.teacher!=='all'){
   if(!active.length||active.some(t=>t.id===state.teacher))return state.teacher;
  }
  return null;
 };
 const teacherPages={agenda:'Minha agenda',reschedules:'Reagendamentos',students:'Alunos',slots:'Horários',blocks:'Bloqueios',settings:'Configurações','student-profile':'Perfil do aluno'};
 const blockReasons=['Férias','Recesso','Feriado','Formação','Ausência','Semana sem aula','Outro'];
 const isFullDayBlock=(b)=>!b.start_time&&!b.end_time;
 const asMinutes=(time)=>{if(!time)return null;const [h,m]=String(time).slice(0,5).split(':').map(Number);return h*60+m;};
 const formatPhone=(phone)=>String(phone||'').replace(/[^0-9]/g,'');
 const whatsappLink=(phone)=>{let digits=formatPhone(phone);if([10,11].includes(digits.length))digits='55'+digits;return /^55\d{10,11}$/.test(digits)?`https://wa.me/${digits}`:'';};
 const teacherPageTitle=()=>teacherPages[state.page]||teacherPages.agenda;
 const navItems=[['agenda','calendar','Agenda'],['reschedules','restore','Reagendamentos'],['students','students','Alunos'],['slots','clock','Horários'],['blocks','lock','Bloqueios'],['settings','settings','Configurações']];
 const navIcon=(name)=>typeof iconSvg==='function'?iconSvg(name,18):'<svg class="camp-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/></svg>';
 function adminNav(){return `<aside class="cal-secondary-sidebar"><h2>Calendário</h2><nav aria-label="Áreas do calendário">${navItems.filter(([id])=>id!=='settings').map(([id,icon,label])=>`<button type="button" class="${state.page===id?'active':''}" data-action="calTeacherPage" data-page="${id}"><span class="cal-nav-icon" aria-hidden="true">${navIcon(icon)}</span>${label}</button>`).join('')}</nav></aside>`;}
 const weekRangeLabel=(start)=>`${dateBR(start)} · ${dateBR(shift(start,6))}`;
 const data=()=>state.snapshot||{teachers:[],slots:[],blocks:[],lessons:[],interviews:[],students:[],teacher_access:[],roster:[],pauses:[]};
 const studentForContract=(id)=>data().students.find(x=>x.contract_id===id);
 const studentForStudentId=(id)=>data().students.find(x=>x.student_id===id);
 const classForContract=(id)=>data().lessons.filter(x=>x.contract_id===id && x.status!=='cancelled').sort((a,b)=>(a.date||'9999-12-31').localeCompare(b.date||'9999-12-31')||String(a.time||'').localeCompare(String(b.time||'')));
 const studentSummaryFor=(id)=>studentForStudentId(id)||null;
 const classSummaryFor=(id)=>classForContract(id).filter(x=>x.date&&x.date>=today()&&['reserved','scheduled'].includes(x.status)).slice(0,4);
 const hasAccess=(id)=>!!data().teacher_access?.some(x=>x.teacher_id===id);
 const toastError=(e)=>toast(e?.message||String(e),true);
 const statusText={reserved:'Pré-reserva',scheduled:'Agendada',completed:'Realizada',absent_consumed:'Falta contabilizada',needs_reschedule:'Reagendamento pendente',cancelled:'Cancelada'};
 const activeLesson=(x)=>['reserved','scheduled','completed','absent_consumed'].includes(x.status);
 const textStatus=(x)=>statusText[x]||x;
 const niceTime=(v)=>String(v||'').slice(0,5);
 const teacherName=(id)=>data().teachers.find(t=>t.id===id)?.name||db.teachers.find(t=>t.id===id)?.name||'Professor';
 const safeAttr=(s)=>safe(s==null?'':String(s));
 const control=(action,label,extra='',cls='light')=>`<button type="button" class="btn mini ${cls}" data-action="${action}" ${extra}>${label}</button>`;
 const escapeDate=(s)=>s?dateBR(s):'A reagendar';
 const sessionsFor=(date,teacher=null)=>data().lessons.filter(l=>l.date===date&&(!teacher||l.teacher_id===teacher)&&l.status!=='cancelled').sort((a,b)=>niceTime(a.time).localeCompare(niceTime(b.time)));
 const interviewsFor=(date,teacher=null)=>(data().interviews||[]).filter(a=>a.date===date&&(!teacher||a.teacher_id===teacher)&&['scheduled','completed'].includes(a.state)).sort((a,b)=>niceTime(a.time).localeCompare(niceTime(b.time)));
 const blocksFor=(date,teacher=null)=>data().blocks.filter(b=>date>=b.from&&date<=b.to&&(!teacher||!b.teacher_id||b.teacher_id===teacher));
 const pausesFor=(date,teacher=null,student=null)=>(data().pauses||[]).filter(p=>{const from=p.from||p.start_date;const to=p.to||p.end_date;return date>=from&&date<=to&&(!teacher||!p.teacher_id||p.teacher_id===teacher)&&(!student||p.student_id===student);});
 const startOfWeek=(s)=>shift(s,-parse(s).getDay());
 const monthBounds=(refDate=null)=>{const base=refDate||state.selected;const start=iso(new Date(parse(base).getFullYear(),parse(base).getMonth(),1));return {p_from:shift(start,-35),p_to:shift(monthShift(start,2),-1)};};
 const canCancelOrDeleteLesson=(l)=>!!l&&['scheduled','reserved','needs_reschedule'].includes(l.status)&&(!l.date||l.date>=today());
 const isV9Active=()=>typeof localStorage!=='undefined'&&localStorage.getItem('campanella:cal:v9')!=='false';

 async function load(customBounds=null){
  if(!school())return;
  const bounds=customBounds||monthBounds();
  const args={p_school:school(),...bounds,p_teacher:teacherMode()?ui.teacherId:null};
  state.loading=true;
  try {
   const [snap,roster,pauses]=await Promise.all([
    call('calendar_overview',args),
    call('calendar_weekly_roster',{p_school:school(),p_teacher:teacherMode()?ui.teacherId:null}).catch(err=>{console.warn('Grade de alunos requer SQL V6.6',err.message);return [];}),
    call('calendar_list_student_pauses',{p_school:school(),p_student:null,p_from:null,p_to:null}).catch(err=>{console.warn('Pausas do aluno requer SQL v8.8.2',err.message);return [];})
   ]);
   state.snapshot=snap;
   state.snapshotSchool=school();
   state.snapshotBounds={from:bounds.p_from,to:bounds.p_to,school:school(),teacher:args.p_teacher};
   if(state.snapshot){
    state.snapshot.roster=Array.isArray(roster)?roster:[];
    state.snapshot.pauses=Array.isArray(pauses)?pauses:[];
   }
  }
  finally{state.loading=false;}
 }
 async function ensureRangeLoaded(fromDate,toDate){
  if(!school())return;
  const b=state.snapshotBounds;
  const curTeacher=teacherMode()?ui.teacherId:null;
  const needLoad=!state.snapshot||!b||b.school!==school()||b.teacher!==curTeacher||(fromDate&&fromDate<b.from)||(toDate&&toDate>b.to);
  if(needLoad){
   await load(monthBounds(fromDate||state.selected));
  }
 }
 function clearStudentState(){
  state.studentId=null;
  state.studentProfile=null;
  state.studentReports=[];
  if(v9&&typeof v9.clearStudentMode==='function')v9.clearStudentMode(false);
  if(v9&&typeof v9.invalidateCaches==='function')v9.invalidateCaches();
  if(typeof window!=='undefined'&&window.location.hash&&window.location.hash.includes('aluno=')){
   try{history.replaceState({},'',window.location.pathname+window.location.search+'#/agenda');}catch(_){}
  }
 }
 async function loadSafe(){try{await load();}catch(e){console.warn('Calendario V6 indisponivel ate aplicar SQL 14',e);state.snapshot=null;}}
 async function getTeacherAccess(){return await call('calendar_my_access')||[];}
 const cleanInviteToken=(raw)=>String(raw||'').split(/[#&?]/)[0].trim();
 async function processPendingInvite(){
  if(!ui.user)return;
  const raw=localStorage.getItem('campanella:v6:convite');
  const token=cleanInviteToken(raw);
  if(token){
   try{
    await call('calendar_accept_invite',{p_token:token});
    localStorage.removeItem('campanella:v6:convite');
    localStorage.removeItem('campanella:v6:convite_signup_done');
    toast('Acesso docente ativado com sucesso.');
    return;
   }catch(e){console.warn('Convite docente pendente:',e.message);}
  }
  try{
   const res=await call('accept_my_pending_invites');
   if(Number(res?.teacher_accepted)>0){
    localStorage.removeItem('campanella:v6:convite');
    localStorage.removeItem('campanella:v6:convite_signup_done');
    toast('Acesso docente ativado com sucesso.');
   }
  }catch(e){}
 }
 async function switchTeacherSchool(schoolId){
  if(!teacherMode())throw new Error('Acesso exclusivo do portal docente');
  const membership=ui.teacherAccess?.find(a=>a.school_id===schoolId);
  if(!membership)throw new Error('Você não tem convite ativo nessa escola');
  clearStudentState();
  ui.schoolId=membership.school_id;ui.teacherId=membership.teacher_id;
  ui.teacherSchoolName=membership.school_name;state.teacher=membership.teacher_id;
  state.selected=today();await load();renderCalendar();
 }
 async function enterTeacherIfApplicable(){
  const access=await getTeacherAccess();
  ui.teacherAccess=access;
  if(ui.schools.length)return false;
  const first=access[0];if(!first)return false;
  ui.role='teacher';ui.teacherId=first.teacher_id;ui.schoolId=first.school_id;
  ui.teacherSchoolName=first.school_name;ui.page='calendar';state.teacher=first.teacher_id;
  await load();return true;
 }

 async function inviteLanding(rawToken,session,opts={}){
  const token=cleanInviteToken(rawToken||localStorage.getItem('campanella:v6:convite'));
  state.inviteToken=token;
  if(session?.user){
   ui.user=session.user;
   if(token){
    try{
     await call('calendar_accept_invite',{p_token:token});
     localStorage.removeItem('campanella:v6:convite');
     localStorage.removeItem('campanella:v6:convite_signup_done');
     history.replaceState({},'',location.pathname);
     toast('Acesso docente ativado com sucesso.');
     return initialize();
    }catch(e){
     try{await call('accept_my_pending_invites');}catch(_){}
     const access=await getTeacherAccess().catch(()=>[]);
     if(access.length){
      localStorage.removeItem('campanella:v6:convite');
      localStorage.removeItem('campanella:v6:convite_signup_done');
      history.replaceState({},'',location.pathname);
      toast('E-mail confirmado e acesso docente ativo.');
      return initialize();
     }
    }
   }else{
    try{await call('accept_my_pending_invites');}catch(_){}
    const access=await getTeacherAccess().catch(()=>[]);
    if(access.length){
     history.replaceState({},'',location.pathname);
     toast('E-mail confirmado e acesso docente ativo.');
     return initialize();
    }
   }
  }
  let preview=null;
  if(token){try{preview=await call('calendar_invite_preview',{p_token:token});}catch(e){console.warn(e);}}
  const savedEmail=localStorage.getItem('campanella:v6:convite_email')||localStorage.getItem('campanella:v6:convite_signup_done')||'';
  if(!preview){
   if(opts?.emailConfirmed||savedEmail){
    document.getElementById('app').innerHTML=authWrap(`<div class="eyebrow">E-mail confirmado</div><h2>Acesse seu calendário docente</h2><p class="muted">Seu e-mail já foi confirmado. Digite sua senha abaixo para entrar e acessar o calendário da escola.</p><form id="calTeacherLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(savedEmail)}" required></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn" type="submit">Entrar no calendário →</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Ir ao login principal</button>`);
    return;
   }
   document.getElementById('app').innerHTML=authWrap(`<h2>Convite indisponível</h2><p class="muted">O link expirou, foi revogado ou já foi utilizado. Solicite outro convite à escola.</p><div class="divider" style="margin:20px 0;border-bottom:1px solid #e2e8f0"></div><p class="small muted">Já confirmou seu e-mail e concluiu seu cadastro? Entre abaixo:</p><form id="calTeacherLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" required></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn" type="submit">Entrar no calendário</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Ir ao login</button>`);
   return;
  }
  localStorage.setItem('campanella:v6:convite',token);
  if(preview.email)localStorage.setItem('campanella:v6:convite_email',preview.email);
  if(session?.user){
   document.getElementById('app').innerHTML=authWrap(`<h2>Convite para ${safe(preview.teacher_name)}</h2><p class="muted">Este convite foi emitido para <strong>${safe(preview.email)}</strong>, mas você está conectado como <strong>${safe(session.user.email||'')}</strong>.</p><button class="btn" data-action="calSwitchInviteAccount">Entrar com outro e-mail</button>`);
   return;
  }
  const confirmedHint=!!(opts?.emailConfirmed||preview.email_confirmed||preview.account_exists||preview.already_used||localStorage.getItem('campanella:v6:convite_signup_done')?.toLowerCase()===String(preview.email||'').toLowerCase());
  const loginFormMarkup=`<form id="calTeacherLogin" class="auth-form"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(preview.email)}" readonly></label><label class="field"><span>Senha da conta</span><input name="password" type="password" required></label><button class="btn ${confirmedHint?'':'light'}" type="submit">Entrar e aceitar convite</button></form>`;
  const signupFormMarkup=`<form id="calTeacherSignup" class="auth-form"><label class="field"><span>E-mail convidado</span><input name="email" type="email" value="${safe(preview.email)}" readonly required></label><label class="field"><span>Senha (mínimo 8 caracteres)</span><input name="password" type="password" minlength="8" required autocomplete="new-password"></label><label class="field"><span>Confirme a senha</span><input name="confirm" type="password" minlength="8" required></label><button class="btn ${confirmedHint?'light':''}" type="submit">Criar acesso docente</button></form>`;
  const markup=confirmedHint
   ?`<div class="eyebrow">Convite exclusivo de professor</div><h2>E-mail confirmado!</h2><p class="muted"><strong>${safe(preview.teacher_name)}</strong> · ${safe(preview.school_name)}</p><div class="inline-note" role="status">Seu e-mail foi confirmado. Digite a senha que você cadastrou para ativar seu acesso e abrir o calendário.</div>${loginFormMarkup}<div class="divider" style="margin:24px 0;border-bottom:1px solid #e2e8f0"></div><p class="small muted">Ainda não cadastrou sua senha?</p>${signupFormMarkup}`
   :`<div class="eyebrow">Convite exclusivo de professor</div><h2>Bem-vindo ao calendário</h2><p class="muted"><strong>${safe(preview.teacher_name)}</strong> · ${safe(preview.school_name)}</p><p class="form-note">Somente o endereço ${safe(preview.email)} poderá ativar este convite. O cadastro docente não está disponível no cadastro administrativo comum.</p>${signupFormMarkup}<div class="divider" style="margin:24px 0;border-bottom:1px solid #e2e8f0"></div><p class="small muted">Já possui conta Campanella ou já confirmou seu e-mail?</p>${loginFormMarkup}`;
  document.getElementById('app').innerHTML=authWrap(markup);
 }
 function teacherShell(){
  return `<div class="shell cal-teacher-shell"><aside class="sidebar">${typeof window!=='undefined'&&window.brandMarkup?window.brandMarkup(true):'<div class="brand" aria-label="Campanella"><img class="brand-logo brand-logo-horizontal brand-logo-light" src="./assets/img/logo-horizontal-color.png" alt="Campanella"><img class="brand-logo brand-logo-icon brand-logo-light" src="./assets/img/logo-icon-color.png" alt="Campanella"></div>'}<div class="sidebar-current"><span class="sidebar-current-label">ESCOLA</span><span class="sidebar-current-name">${safe(ui.teacherSchoolName||'Minha escola')}</span>${ui.teacherAccess?.length>1?`<div class="cal-school-picker">${ui.teacherAccess.map(m=>`<button type="button" class="btn mini ${ui.schoolId===m.school_id?'':'light'}" data-action="calSwitchTeacherSchool" data-id="${m.school_id}">${safe(m.school_name)}</button>`).join('')}</div>`:''}${ui.schools?.length?`<button type="button" class="btn mini light" style="margin-top:8px;width:100%" data-action="switchToAdminMode">Painel administrativo</button>`:''}</div><nav class="nav cal-teacher-nav">${navItems.map(([key,icon,label])=>`<button class="nav-btn ${state.page===key?'active':''}" data-action="calTeacherPage" data-page="${key}"><span class="cal-nav-icon" aria-hidden="true">${navIcon(icon)}</span><span>${label}</span></button>`).join('')}</nav><div class="sidebar-bottom"><div class="small muted" style="padding:14px">${safe(ui.user?.email||'')}</div><button class="btn mini light" style="margin:10px" data-action="logout">Sair da conta</button></div></aside><div class="workspace"><div class="topbar"><b>${safe(teacherPageTitle())}</b><div class="topbar-right">${(typeof window!=='undefined'&&window.themeToggleMarkup?window.themeToggleMarkup():'')}<span class="topbar-chip">Professor</span></div></div><main id="pageContent" class="content"></main></div></div>`;
 }
 function dayCard(l){
  const canReport = l.status !== 'cancelled' && l.date && l.date <= today();
  const reportBtn = canReport ? `<button type="button" class="btn mini ${l.has_report?'light':'primary'}" data-action="calOpenClassReport" data-id="${l.id}">${l.has_report?'📖 Report':'Registrar Class Report'}</button>` : '';
  const actions=(l.status==='scheduled'||l.status==='needs_reschedule'||canReport)?`<details class="contract-actions-dropdown"><summary class="table-action-btn" aria-label="Ações da aula"><span>Ações</span> <span aria-hidden="true">⌄</span></summary><div class="contract-actions-popover" role="menu">${canReport?`<button type="button" role="menuitem" class="contract-menu-item" data-action="calOpenClassReport" data-id="${l.id}">${l.has_report?'Ver Class Report':'Registrar Class Report'}</button>`:''}${['scheduled','needs_reschedule','reserved'].includes(l.status)?`<button type="button" role="menuitem" class="contract-menu-item" data-action="calReschedule" data-id="${l.id}">Reagendar para data</button><button type="button" role="menuitem" class="contract-menu-item" data-action="calSkipLesson" data-id="${l.id}">Pular data (jogar p/ o final)</button>`:''}</div></details>`:'';
  const name=safe(l.student_name||'Aluno') + (l.has_report ? ' 📖' : '');
  return `<div class="cal-lesson ${l.status==='needs_reschedule'?'is-pending':''}"><div class="cal-lesson-time">${safe(niceTime(l.time)||'—')}<small>${l.duration} min</small></div><div class="cal-lesson-text"><strong>${name}</strong><span>Aula ${l.lesson_number}/${safe(l.total||'?')} · ${safe(teacherName(l.teacher_id))}</span><small class="cal-status cal-status-${safe(l.status)}">${safe(textStatus(l.status))}</small></div><div class="cal-lesson-actions" style="display:flex;align-items:center;gap:6px;">${reportBtn}${actions}</div></div>`;
 }
 function interviewDayCard(iv){return `<div class="cal-lesson is-interview"><div class="cal-lesson-time">${safe(niceTime(iv.time)||'—')}<small>${Number(iv.duration||30)} min</small></div><div class="cal-lesson-text"><strong>Entrevista · ${safe(iv.student_name||'Lead')}</strong><span>${safe(iv.service||'Entrevista comercial')} · ${safe(teacherName(iv.teacher_id))}</span><small class="cal-status cal-status-interview">${iv.state==='completed'?'Entrevista realizada':'Entrevista agendada'}</small></div><div class="cal-lesson-actions">${control('calInterview','Ver entrevista',`data-id="${safeAttr(iv.id)}"`,'light')}</div></div>`;}
 function dayView(){
  const teacher=selectedTeacher();const selected=state.selected,lessons=sessionsFor(selected,teacher),interviews=interviewsFor(selected,teacher),blocks=blocksFor(selected,teacher);
  const combined=[...lessons.map(l=>({kind:'lesson',time:niceTime(l.time),item:l})),...interviews.map(iv=>({kind:'interview',time:niceTime(iv.time),item:iv}))].sort((a,b)=>a.time.localeCompare(b.time));
  const fullDay=blocks.some(isFullDayBlock);
  const oneOffs=data().slots.filter(s=>s.active&&s.slot_date===selected&&(!teacher||s.teacher_id===teacher)&&!lessons.some(l=>l.teacher_id===s.teacher_id&&asMinutes(l.time)<asMinutes(s.time)+Number(s.duration||60)&&asMinutes(s.time)<asMinutes(l.time)+Number(l.duration||60)));
  return `<div class="cal-day ${fullDay?'is-blocked':''}"><h3>${safe(parse(selected).toLocaleDateString('pt-BR',{weekday:'long',day:'numeric',month:'long'}))}</h3>${blocks.length?blocks.map(x=>`<div class="cal-block-alert ${state.highlightedBlockId===x.id?'is-highlighted':''}" data-block-id="${safeAttr(x.id)}" data-action="calBlockDetail" data-id="${safeAttr(x.id)}" style="cursor:pointer">${navIcon('lock')} ${safe(x.reason)}${x.start_time?' · '+safe(niceTime(x.start_time))+'–'+safe(niceTime(x.end_time)):''}</div>`).join(''):''}${combined.length?combined.map(x=>x.kind==='interview'?interviewDayCard(x.item):dayCard(x.item)).join(''):'<p class="muted">Nenhuma aula agendada para este dia.</p>'}
  ${oneOffs.length?`<div class="cal-oneoff-list"><h4>Horários avulsos disponíveis</h4>${oneOffs.map(s=>`<button type="button" class="cal-oneoff-chip" data-action="calSlotDetails" data-id="${safeAttr(s.id)}">${safe(niceTime(s.time))} · ${Number(s.duration)} min · ${safe(teacherName(s.teacher_id))}</button>`).join('')}</div>`:''}</div>`;
 }
 const CLASSIC_WEEK_HOUR_PX=60;
 const CLASSIC_NAME_CONNECTORS=new Set(['da','de','do','das','dos','e']);
 function formatClassicStudentName(fullName,compactCols=false){
  const raw=String(fullName||'').trim();
  if(!raw)return 'Aluno';
  if(raw.includes('&')){
   return raw.split('&').map(part=>formatClassicStudentName(part.trim(),true)).filter(Boolean).join(' & ');
  }
  const parts=raw.split(/\s+/).filter(Boolean);
  if(parts.length<=1)return parts[0];
  const isCompound=!compactCols&&parts.length>=3&&parts[0].length<=5&&!CLASSIC_NAME_CONNECTORS.has(parts[1].toLowerCase());
  if(isCompound){
   const surname=parts.slice(2).find(p=>!CLASSIC_NAME_CONNECTORS.has(p.toLowerCase()))||parts[2];
   return `${parts[0]} ${parts[1]} ${surname[0].toUpperCase()}.`;
  }
  const surname=parts.slice(1).find(p=>!CLASSIC_NAME_CONNECTORS.has(p.toLowerCase()))||parts[parts.length-1];
  return `${parts[0]} ${surname[0].toUpperCase()}.`;
 }
 function layoutClassicWeekEvents(rawEvents){
  const items=rawEvents.map(ev=>{
   const startMin=asMinutes(ev.item.time);
   const dur=Math.max(15,Number(ev.item.duration||(ev.kind==='interview'?30:60)));
   return {...ev,startMin,durMin:dur,endMin:startMin==null?null:startMin+dur};
  }).filter(ev=>ev.startMin!=null).sort((a,b)=>a.startMin-b.startMin||(b.endMin-b.startMin)-(a.endMin-a.startMin));
  const visible=[];
  const overflows=[];
  let cluster=[],clusterEnd=-1;
  const flush=()=>{
   if(!cluster.length)return;
   const colEnds=[];
   for(const ev of cluster){
    let col=0;
    while(col<colEnds.length&&colEnds[col]>ev.startMin)col++;
    colEnds[col]=ev.endMin;
    ev.col=col;
   }
   const totalCols=Math.max(1,colEnds.length);
   const hasOverflow=totalCols>=3;
   const displayCols=Math.min(2,totalCols);
   const hidden=[];
   for(const ev of cluster){
    ev.totalCols=totalCols;
    ev.displayCols=displayCols;
    ev.hasOverflow=hasOverflow;
    if(ev.col<2)visible.push(ev);
    else hidden.push(ev);
   }
   if(hidden.length){
    hidden.sort((a,b)=>a.startMin-b.startMin||(b.endMin-b.startMin)-(a.endMin-a.startMin));
    let cur=null;
    for(const h of hidden){
     if(!cur){
      cur={startMin:h.startMin,endMin:h.endMin,items:[h]};
     }else if(h.startMin<cur.endMin){
      cur.endMin=Math.max(cur.endMin,h.endMin);
      cur.items.push(h);
     }else{
      overflows.push(cur);
      cur={startMin:h.startMin,endMin:h.endMin,items:[h]};
     }
    }
    if(cur)overflows.push(cur);
   }
   cluster=[];clusterEnd=-1;
  };
  for(const ev of items){
   if(!cluster.length){cluster=[ev];clusterEnd=ev.endMin;}
   else if(ev.startMin<clusterEnd){cluster.push(ev);clusterEnd=Math.max(clusterEnd,ev.endMin);}
   else{flush();cluster=[ev];clusterEnd=ev.endMin;}
  }
  flush();
  return {visible,overflows};
 }
 function weekView(){
  const dates=Array.from({length:7},(_,i)=>shift(startOfWeek(state.selected),i));
  const teacher=selectedTeacher();
  const lessonPool=dates.flatMap(d=>sessionsFor(d,teacher));
  const interviewPool=dates.flatMap(d=>interviewsFor(d,teacher));
  const slotPool=data().slots.filter(s=>s.active&&(teacher===null||s.teacher_id===teacher)&&((s.slot_date&&dates.includes(s.slot_date))||(s.slot_date===null&&dates.some(d=>parse(d).getDay()===s.weekday))));
  let min=8*60,max=20*60;
  for(const l of lessonPool){const start=asMinutes(l.time);if(start!=null){min=Math.min(min,start-60);max=Math.max(max,start+Number(l.duration||60)+60);}}
  for(const iv of interviewPool){const start=asMinutes(iv.time);if(start!=null){min=Math.min(min,start-60);max=Math.max(max,start+Number(iv.duration||30)+60);}}
  for(const s of slotPool){const start=asMinutes(s.time);if(start!=null){min=Math.min(min,start-60);max=Math.max(max,start+Number(s.duration||60)+60);}}
  min=Math.max(6*60,Math.floor(min/60)*60);max=Math.min(23*60,Math.ceil(max/60)*60);if(max-min<8*60)max=min+8*60;
  const hours=Array.from({length:Math.max(1,Math.round((max-min)/60))},(_,i)=>min+i*60);
  const total=max-min;
  const pxPerMin=CLASSIC_WEEK_HOUR_PX/60;
  return `<div class="cal-week-grid" style="--cal-hours:${hours.length};--cal-minutes:${min};--cal-total:${total};--hour-h:${CLASSIC_WEEK_HOUR_PX}px"><div class="cal-week-grid-head"><div class="cal-week-time-spacer"></div>${dates.map(d=>`<button type="button" class="cal-week-head-day ${d===today()?'is-today':''}" data-action="calOpenDay" data-date="${d}"><b>${shortDays[parse(d).getDay()]}</b><span>${dateBR(d)}</span></button>`).join('')}</div><div class="cal-week-grid-body"><div class="cal-week-time-col">${hours.map(h=>`<div class="cal-week-time-label">${String(Math.floor(h/60)).padStart(2,'0')}:00</div>`).join('')}</div>${dates.map(d=>{const lessons=sessionsFor(d,teacher);const interviews=interviewsFor(d,teacher);const blocks=blocksFor(d,teacher);const full=blocks.filter(isFullDayBlock);const partial=blocks.filter(b=>!isFullDayBlock(b));const fullHl=full.find(b=>b.id===state.highlightedBlockId);const datedSlots=slotPool.filter(s=>s.slot_date===d&&!lessons.some(l=>l.teacher_id===s.teacher_id&&asMinutes(l.time)<asMinutes(s.time)+Number(s.duration||60)&&asMinutes(s.time)<asMinutes(l.time)+Number(l.duration||60)));const {visible:laidOut,overflows}=layoutClassicWeekEvents([...lessons.map(l=>({kind:'lesson',item:l})),...interviews.map(iv=>({kind:'interview',item:iv}))]);return `<div class="cal-week-day-col ${full.length?'blocked-full':''}" data-date="${d}">${full.length?`<div class="cal-week-all-day ${fullHl?'is-highlighted':''}" data-block-id="${safeAttr((fullHl||full[0]).id)}" data-action="calBlockDetail" data-id="${safeAttr((fullHl||full[0]).id)}" style="cursor:pointer">${full.map(b=>safe(b.reason)).join(' · ')}</div>`:'<div class="cal-week-all-day empty">Disponível</div>'}<div class="cal-week-body-inner cal-readonly" aria-label="Aulas de ${dateBR(d)}">${hours.map(()=>`<div class="cal-week-hour-line"></div>`).join('')}${datedSlots.map(s=>{const start=asMinutes(s.time);if(start==null)return '';const dur=Math.max(15,Number(s.duration||60));const topPx=(start-min)*pxPerMin;const heightPx=Math.max(14,dur*pxPerMin-2);const slotTip=`${niceTime(s.time)} · Horário avulso (${dur} min) · ${teacherName(s.teacher_id)}`;return `<button type="button" class="cal-week-oneoff" style="top:${topPx}px;height:${heightPx}px" data-action="calSlotDetails" data-id="${safeAttr(s.id)}" title="${safeAttr(slotTip)}" aria-label="${safeAttr(slotTip)}"><strong>${safe(niceTime(s.time))} · Avulso</strong><span>${safe(teacherName(s.teacher_id))}</span></button>`;}).join('')}${partial.map(b=>{const start=asMinutes(b.start_time),end=asMinutes(b.end_time);if(start==null||end==null)return '';const topPx=(start-min)*pxPerMin;const heightPx=Math.max(14,(end-start)*pxPerMin-2);return `<div class="cal-week-block-band ${b.id===state.highlightedBlockId?'is-highlighted':''}" data-block-id="${safeAttr(b.id)}" data-action="calBlockDetail" data-id="${safeAttr(b.id)}" style="top:${topPx}px;height:${heightPx}px;cursor:pointer" title="${safeAttr(b.reason)}">${safe(b.reason)}</div>`;}).join('')}${laidOut.map(ev=>{const topPx=(ev.startMin-min)*pxPerMin;const rawHeightPx=(ev.endMin-ev.startMin)*pxPerMin;const heightPx=Math.max(14,rawHeightPx-2);const isNarrow=ev.displayCols>=2||ev.hasOverflow;let hPos='left:2px;width:calc(100% - 4px);right:auto;';if(ev.hasOverflow){hPos=ev.col===0?'left:2px;width:calc(41% - 3px);right:auto;':'left:calc(41% + 1px);width:calc(41% - 3px);right:auto;';}else if(ev.displayCols===2){hPos=ev.col===0?'left:2px;width:calc(50% - 3px);right:auto;':'left:calc(50% + 1px);width:calc(50% - 3px);right:auto;';}const pos=`top:${topPx}px;height:${heightPx}px;${hPos}`;const sizeCls=heightPx<36?'is-tight':(heightPx<54?'is-compact':'');const narrowCls=isNarrow?'is-narrow':'';if(ev.kind==='interview'){const iv=ev.item;const fullName=iv.student_name||'Lead';const shortName=formatClassicStudentName(fullName,isNarrow);const statusTxt=iv.state==='completed'?'Realizada':'Entrevista agendada';const tip=`Entrevista · ${fullName} · ${niceTime(iv.time)} (${ev.durMin} min) · ${statusTxt} · ${teacherName(iv.teacher_id)}`;return `<button type="button" class="cal-week-card interview ${iv.state==='completed'?'done':''} ${sizeCls} ${narrowCls}" style="${pos}" data-action="calInterview" data-id="${safeAttr(iv.id)}" data-start-min="${ev.startMin}" data-end-min="${ev.endMin}" title="${safeAttr(tip)}" aria-label="${safeAttr(tip)}"><strong>${isNarrow?safe(shortName):`Entrevista · ${safe(shortName)}`}</strong><span>${safe(niceTime(iv.time))}${isNarrow?'':` · ${ev.durMin} min`}</span><small>${iv.state==='completed'?'Realizada':'Entrevista'}</small></button>`;}const l=ev.item;const fullName=l.student_name||'Aluno';const shortName=formatClassicStudentName(fullName,isNarrow);const statusTxt=textStatus(l.status);const tip=`${fullName} · ${niceTime(l.time)} (${ev.durMin} min) · Aula ${l.lesson_number}/${l.total||'?'} · ${statusTxt} · ${teacherName(l.teacher_id)}`;return `<button type="button" class="cal-week-card ${l.status==='completed'?'done':''} ${l.status==='needs_reschedule'?'pending':''} ${sizeCls} ${narrowCls}" style="${pos}" data-action="calLesson" data-id="${l.id}" data-start-min="${ev.startMin}" data-end-min="${ev.endMin}" title="${safeAttr(tip)}" aria-label="${safeAttr(tip)}"><strong>${safe(shortName)}</strong><span>${safe(niceTime(l.time))}${isNarrow?'':` · Aula ${l.lesson_number}`}</span><small>${safe(statusTxt)}</small></button>`;}).join('')}${overflows.map(ov=>{const topPx=(ov.startMin-min)*pxPerMin;const heightPx=Math.max(14,(ov.endMin-ov.startMin)*pxPerMin-2);const pos=`top:${topPx}px;height:${heightPx}px;left:calc(82% + 1px);width:calc(18% - 3px);right:auto;`;const summary=ov.items.map(h=>`${h.item.student_name||(h.kind==='interview'?'Lead':'Aluno')} (${niceTime(h.item.time)})`).join('; ');const tip=`+${ov.items.length} aula(s) neste horário: ${summary} — clique para abrir o dia`;return `<button type="button" class="cal-week-overflow-card" style="${pos}" data-action="calOpenDay" data-date="${d}" data-start-min="${ov.startMin}" data-end-min="${ov.endMin}" title="${safeAttr(tip)}" aria-label="${safeAttr(tip)}"><strong>+${ov.items.length}</strong></button>`;}).join('')}</div></div>`;}).join('')}</div></div>`;
 }
 function monthView(){
  const month=parse(state.selected);month.setDate(1);
  const first=shift(iso(month),-month.getDay());const teacher=selectedTeacher();
  return `<div class="cal-month"><div class="cal-month-weekdays">${shortDays.map(x=>`<b>${x}</b>`).join('')}</div><div class="cal-month-grid">${Array.from({length:42},(_,i)=>{
   const d=shift(first,i),n=sessionsFor(d,teacher),ivs=interviewsFor(d,teacher),bl=blocksFor(d,teacher),oneOffs=data().slots.filter(s=>s.active&&s.slot_date===d&&(!teacher||s.teacher_id===teacher)),other=parse(d).getMonth()!==month.getMonth(),full=bl.some(isFullDayBlock);
   const hlBlock=bl.find(b=>b.id===state.highlightedBlockId)||bl[0];
   return `<button type="button" class="cal-month-day ${other?'other':''} ${d===state.selected?'chosen':''} ${d===today()?'is-today':''} ${full?'full-blocked':''}" data-action="calOpenDay" data-date="${d}"><b>${parse(d).getDate()}</b>${bl.length?`<small class="cal-month-block ${hlBlock&&hlBlock.id===state.highlightedBlockId?'is-highlighted':''}" data-block-id="${safeAttr(hlBlock.id)}">${safe(hlBlock.reason.slice(0,16))}</small>`:''}${n.length?`<small>${n.length} aula${n.length===1?'':'s'}</small>`:''}${ivs.length?`<small class="cal-month-interview">${ivs.length} entrevista${ivs.length===1?'':'s'}</small>`:''}${oneOffs.length?`<small>${oneOffs.length} horário(s) avulso(s)</small>`:''}</button>`;
  }).join('')}</div></div><div class="cal-month-details">${dayView()}</div>`;
 }
 function pendingView(){
  const teacher=selectedTeacher(),pending=data().lessons.filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher));
  return `<section class="panel cal-section"><div class="panel-head"><h2>Aulas para reagendar <span class="cal-count">${pending.length}</span></h2></div>${pending.length?pending.map(l=>`<div class="cal-pending"><div><strong>${safe(l.student_name)}</strong><small>Aula ${l.lesson_number} · ${safe(teacherName(l.teacher_id))} · era ${l.original_date?`${safe(weekNames[parse(l.original_date).getDay()])}, ${dateBR(l.original_date)}`:'A reagendar'} às ${safe(niceTime(l.original_time))}</small></div><div class="cal-pending-actions">${control('calReschedule','Reagendar para data',`data-id="${l.id}"`,'light')}${control('calSkipLesson','Pular data',`data-id="${l.id}"`,'ghost')}</div></div>`).join(''):'<p class="muted">Nenhuma aula pendente de reagendamento.</p>'}</section>`;
 }
 function studentsView(){
  const teacher=selectedTeacher(),items=data().students.filter(s=>!teacher||s.teacher_id===teacher);
  return `<section class="panel cal-section"><div class="panel-head"><h2>${teacherMode()?'Meus alunos':'Alunos dos professores'}</h2></div>${items.length?`<div class="cal-student-grid">${items.map(s=>{const credited=Number(s.done)||0,total=Number(s.total)||0,performed=Number(s.completed??s.done)||0,missing=Math.max(0,total-credited);return `<div class="cal-student cal-student-card" data-action="calStudentDetails" data-id="${safe(s.contract_id)}" role="button" tabindex="0"><strong>${safe(s.name)}</strong><small>${safe(s.course||'Aulas')} · ${safe(teacherName(s.teacher_id))}</small><div class="cal-progress"><span style="width:${Math.min(100,100*credited/Math.max(1,total))}%"></span></div><small>${performed} realizada${performed===1?'':'s'} · ${missing} a cumprir${+s.pending?' · '+s.pending+' a reagendar':''}</small><div class="cal-student-cta" style="display:flex;gap:6px;align-items:center;margin-top:6px;"><button type="button" class="btn mini light" data-action="calV9OpenStudentCalendar" data-id="${safe(s.student_id||s.contract_id)}">Ver calendário</button><span style="margin-left:auto;font-size:12px;color:var(--primary);font-weight:600;">Ver aluno →</span></div></div>`;}).join('')}</div>`:'<p class="muted">Nenhuma matrícula vinculada ao calendário.</p>'}</section>`;
 }

 function legacyAdoptionView(){
  if(teacherMode())return '';
  const selected=selectedTeacher();const adopted=new Set(data().adopted_ids||[]);
  const list=db.contracts.filter(c=>c.status==='signed'&&c.terms?.teacher_id&&!c.terms?.calendar_v6
    &&!adopted.has(c.id)&&(!selected||c.terms.teacher_id===selected)
    &&(c.terms.end_date||'')>=today()&&!!db.teachers.find(t=>t.id===c.terms.teacher_id));
  if(!list.length)return '';
  return `<section class="panel cal-section"><div class="panel-head"><h2>Trazer matrículas anteriores para a agenda</h2></div>${list.slice(0,30).map(c=>`<div class="cal-pending"><div><strong>${safe(lookup('students',c.student_id)?.full_name||c.student_snapshot?.full_name||lookup('leads',c.lead_id)?.name||'Aluno')}</strong><small>${safe(teacherName(c.terms.teacher_id))} · ${safe(c.terms.lessons_count)} aulas contratadas · ${dateBR(c.terms.end_date)}</small></div>${control('calAdoptLegacyOpen','Vincular agenda',`data-id="${c.id}"`)}</div>`).join('')}${list.length>30?'<p class="form-note">Selecione um professor para filtrar o restante das matrículas.</p>':''}</section>`;
 }
 function legacyAdoptionModal(id){
  const c=lookup('contracts',id);if(!c||c.status!=='signed')throw new Error('Matrícula antiga não encontrada');
  const count=Number(c.terms?.lessons_count||0);
  const name=lookup('students',c.student_id)?.full_name||c.student_snapshot?.full_name||lookup('leads',c.lead_id)?.name||'Aluno';
  if(!(count>0))throw new Error('Contrato sem quantidade válida de aulas');
  showModal(`<div class="eyebrow">Vincular matrícula anterior</div><h2>${safe(name)}</h2><p class="modal-intro">Informe o saldo correto antes de criar as aulas futuras. O histórico contratual não será alterado.</p><form id="calAdoptLegacyForm" data-id="${c.id}" data-total="${count}"><label class="field"><span>Aulas já realizadas antes da V6 (declaração da escola)</span><input name="completed_before" type="number" min="0" max="${count}" value="0" required></label>${getFormPicker(c.terms.teacher_id,today())}<div class="form-footer"><button class="btn ghost" type="button" data-action="close">Cancelar</button><button class="btn" type="submit">Criar agenda das aulas restantes</button></div></form>`);
 }
 function weeklySlotEditor(){
  const teacher=selectedTeacher();
  if(!teacher)return `<div class="cal-editor-empty">Selecione um professor para editar a grade.</div>`;
  const slots=data().slots.filter(s=>s.active&&s.teacher_id===teacher&&s.slot_date===null);
  let first=7*60,last=21*60;
  for(const slot of slots){const m=asMinutes(slot.time);if(m==null)continue;first=Math.min(first,Math.max(0,Math.floor(m/60)*60-60));last=Math.max(last,Math.ceil((m+Number(slot.duration||60))/60)*60+60);}
  last=Math.min(24*60,last);const total=last-first;
  const hours=Array.from({length:total/60},(_,i)=>first+i*60);
  const order=[1,2,3,4,5,6,0];
  const head=`<div class="cal-editor-head"><div class="cal-editor-corner">Horário</div>${order.map(day=>`<div class="cal-editor-heading"><strong>${weekNames[day]}</strong><small>${slots.filter(s=>s.weekday===day).length} horário(s)</small></div>`).join('')}</div>`;
  const body=`<div class="cal-editor-body"><div class="cal-editor-times">${hours.map(h=>`<div class="cal-editor-hour-label">${String(Math.floor(h/60)).padStart(2,'0')}:00</div>`).join('')}</div>${order.map(day=>{
   const daySlots=slots.filter(slot=>slot.weekday===day);
   return `<div class="cal-editor-day"><div class="cal-editor-target" data-action="calCreateWeeklyAt" data-weekday="${day}" data-minutes="${first}" data-total="${total}" role="button" tabindex="0" aria-label="Criar horário semanal na ${weekNames[day]}">${daySlots.map(slot=>{
    const m=asMinutes(slot.time),height=Math.max(17,(Number(slot.duration||60)/60)*70),top=((m-first)/60)*70;
    const ending=m+Number(slot.duration||60);
    const endTime=String(Math.floor(ending/60)).padStart(2,'0')+':'+String(ending%60).padStart(2,'0');
    const pupils=(data().roster||[]).filter(r=>r.slot_id===slot.id);
    const pupilLabel=pupils.length?pupils.map(r=>safe(r.student_name)).join(' · '):'Disponível';
    return `<button type="button" class="cal-editor-event ${pupils.length?'cal-editor-occupied':'cal-editor-free'} ${Number(slot.duration||60)<30?'compact':''}" style="top:${top}px;height:${height}px" data-action="calSlotDetails" data-id="${safeAttr(slot.id)}" title="${safeAttr(weekNames[day]+' '+niceTime(slot.time)+' · '+slot.duration+' minutos')}"><strong>${safe(niceTime(slot.time))}–${safe(endTime)}</strong><span>${Number(slot.duration)} min</span><small class="cal-editor-pupil">${pupilLabel}</small></button>`;
   }).join('')}</div></div>`;}).join('')}</div>`;
  return `<div class="cal-editor-scroll"><div class="cal-editor-inner" style="--cal-editor-height:${hours.length*70}px">${head}${body}</div></div>`;
 }
 function slotsView(){
  const teacher=selectedTeacher();
  const recurring=data().slots.filter(s=>s.active&&s.slot_date===null&&(!teacher||s.teacher_id===teacher));
  return `<section class="panel cal-section cal-editor-panel"><div class="panel-head"><div><h2>Grade semanal</h2><p class="cal-editor-caption">Configure a grade de horários do professor.</p></div><div class="cal-editor-head-actions">${control('calNewBulkSlots',`${navIcon('plus')} Cadastrar horários em lote`,'','')}${control('calNewWeeklySlot',`${navIcon('plus')} Horário individual`,'','light')}</div></div>${weeklySlotEditor()}<div class="cal-editor-foot">${recurring.length} horário(s) semanal(is) · Horários avulsos são criados na Agenda.</div></section>`;
 }
 function slotDetail(id){
  const slot=data().slots.find(s=>s.id===id&&s.active);
  if(!slot)throw new Error('Horário não encontrado.');
  const start=asMinutes(slot.time),end=start+Number(slot.duration||60),endTime=String(Math.floor(end/60)).padStart(2,'0')+':'+String(end%60).padStart(2,'0');
  const roster=(data().roster||[]).filter(r=>r.slot_id===slot.id);
  showModal(`<div class="eyebrow">${slot.slot_date?'Agenda · avulso':'Grade semanal'}</div><h2>${slot.slot_date?escapeDate(slot.slot_date):safe(weekNames[slot.weekday])} · ${safe(niceTime(slot.time))}</h2><div class="detail-grid"><div class="detail-item"><span>Professor</span><strong>${safe(teacherName(slot.teacher_id))}</strong></div><div class="detail-item"><span>Duração</span><strong>${Number(slot.duration)} min</strong></div><div class="detail-item"><span>Início</span><strong>${safe(niceTime(slot.time))}</strong></div><div class="detail-item"><span>Término</span><strong>${safe(endTime)}</strong></div></div>${roster.length?`<div class="cal-roster-links"><strong>Alunos neste horário</strong>${roster.map(r=>`<button type="button" class="btn mini light" data-action="calStudentDetails" data-id="${safeAttr(r.contract_id)}">${safe(r.student_name)}</button>`).join('')}</div>`:''}<div class="form-footer"><button class="btn ghost" type="button" data-action="close">Fechar</button>${!slot.slot_date?control('calEditSlot','Editar horário',`data-id="${safeAttr(slot.id)}"`,''):''}${control('calRemoveSlot','Desativar horário',`data-id="${safeAttr(slot.id)}"`,'light')}${control('calDeleteSlot','Excluir horário',`data-id="${safeAttr(slot.id)}"`,'danger')}</div>`);
 }
 function editSlot(id){
  const slot=data().slots.find(s=>s.id===id&&s.active&&s.slot_date===null);
  if(!slot)throw new Error('Horário semanal indisponível.');
  showModal(`<div class="eyebrow">Horários · grade semanal</div><h2>Editar horário</h2>
  <p class="form-note">Professor: <strong>${safe(teacherName(slot.teacher_id))}</strong></p>
  <form id="calEditSlotForm" data-id="${safeAttr(slot.id)}"><div class="form-grid">
  <label class="field"><span>Dia da semana</span><select name="weekday">${weekNames.map((name,i)=>`<option value="${i}" ${i===slot.weekday?'selected':''}>${name}</option>`).join('')}</select></label>
  <label class="field"><span>Hora de início</span><input name="start_time" type="time" value="${safeAttr(niceTime(slot.time))}" required></label>
  <label class="field"><span>Duração (minutos)</span><input name="duration" type="number" min="15" max="240" step="5" value="${Number(slot.duration||60)}" required></label>
  </div><p class="form-note">Aulas futuras deste horário serão alteradas junto com os alunos vinculados. Aulas já realizadas e reagendamentos individuais serão preservados.</p>
  <div class="form-footer"><button class="btn ghost" type="button" data-action="close">Cancelar</button><button class="btn" type="submit">Revisar alteração</button></div></form>`);
 }
 async function loadHistoricalBlocks(){
  try{
   const teacher=selectedTeacher();
   const {data,error}=await sb.rpc('calendar_list_blocks',{
    p_school:ui.schoolId,
    p_from:null,
    p_to:null,
    p_teacher:teacher||null
   });
   if(!error&&Array.isArray(data)){
    state.customBlocksList=data.map(b=>({
     id:b.id,
     from:b.start_date||b.from||b.date_from,
     to:b.end_date||b.to||b.date_to,
     teacher_id:b.teacher_id,
     reason:b.reason,
     start_time:b.start_time,
     end_time:b.end_time,
     affected_count:Number(b.affected_count||0),
     affected_lessons:Array.isArray(b.affected_lessons)?b.affected_lessons:[],
     is_historical:b.is_historical||((b.end_date||b.to)<today())
    }));
   }
  }catch(_){}
 }
 function blockDetail(id){
  const rawList=state.customBlocksList||data().blocks||[];
  const b=rawList.find(x=>x.id===id);
  if(!b)throw new Error('Bloqueio não encontrado.');
  const from=b.from||b.start_date;
  const to=b.to||b.end_date;
  const count=b.affected_count||0;
  const reach=b.teacher_id?safe(teacherName(b.teacher_id)):'Toda a escola';
  const timeStr=b.start_time?`${niceTime(b.start_time)} às ${niceTime(b.end_time)}`:'Dia inteiro';
  const lessons=Array.isArray(b.affected_lessons)?b.affected_lessons:[];

  const lessonsMarkup=lessons.length?`
   <div style="margin-top:16px;">
    <strong style="font-size:13px;display:block;margin-bottom:8px">Aulas afetadas (${lessons.length})</strong>
    <div class="table-wrap">
     <table class="data-table">
      <thead><tr><th>Aluno</th><th>Data</th><th>Horário</th><th>Professor</th></tr></thead>
      <tbody>
       ${lessons.map(l=>`<tr><td><b>${safe(l.student_name||'Aluno')}</b></td><td>${escapeDate(l.date)}</td><td>${safe(l.time||'—')}</td><td>${safe(l.teacher_name||reach)}</td></tr>`).join('')}
      </tbody>
     </table>
    </div>
   </div>`:
   `<div style="margin-top:16px;padding:12px;background:var(--bg-card,#f8fafc);border-radius:6px;color:var(--muted,#64748b);font-size:13px;">Nenhuma aula foi afetada por este bloqueio.</div>`;

  showModal(`
   <div class="eyebrow">Calendário de aulas · Bloqueio</div>
   <h2>${safe(b.reason)}</h2>
   <div class="detail-grid">
    <div class="detail-item"><span>Período</span><strong>${escapeDate(from)} a ${escapeDate(to)}</strong></div>
    <div class="detail-item"><span>Alcance</span><strong>${reach}</strong></div>
    <div class="detail-item"><span>Horário</span><strong>${safe(timeStr)}</strong></div>
    <div class="detail-item"><span>Aulas afetadas</span><strong>${count>0?count+' aula(s)':'Nenhuma'}</strong></div>
   </div>
   ${lessonsMarkup}
   <div class="form-footer" style="margin-top:20px;display:flex;justify-content:space-between">
    <button type="button" class="btn ghost" data-action="close">Fechar</button>
    ${control('calCancelBlock','Cancelar este bloqueio',`data-id="${b.id}"`,'danger')}
   </div>
  `);
 }
 function blocksView(){
  const teacher=selectedTeacher();
  const filter=state.blocksFilter||'active';
  const rawList=state.customBlocksList||data().blocks||[];
  let blocks=rawList.map(b=>({
   ...b,
   from:b.from||b.start_date||b.date_from,
   to:b.to||b.end_date||b.date_to
  })).filter(b=>!teacher||!b.teacher_id||b.teacher_id===teacher);
  if(filter==='active')blocks=blocks.filter(b=>(b.to||b.from)>=today());
  else if(filter==='past')blocks=blocks.filter(b=>(b.to||b.from)<today());
  return `<section class="panel cal-section"><div class="panel-head"><h2>Bloqueios</h2><div class="actions"><label class="small">Período <select id="calBlocksPeriodSelect"><option value="active" ${filter==='active'?'selected':''}>Próximos e atuais</option><option value="past" ${filter==='past'?'selected':''}>Passados</option><option value="all" ${filter==='all'?'selected':''}>Todos</option></select></label>${control('calNewBlock','+ Bloquear período','','')}</div></div>${blocks.length?blocks.map(b=>{
   const isHist=b.is_historical||(b.to||b.from)<today();
   const count=b.affected_count||0;
   const countLabel=count>0?`${count} aula(s) afetada(s)`:'nenhuma aula afetada';
   return `<div class="cal-block-row"><span class="cal-nav-icon">${navIcon('lock')}</span><div style="flex:1;cursor:pointer" data-action="calBlockDetail" data-id="${b.id}"><strong><a href="javascript:void(0)" style="color:inherit;text-decoration:underline">${safe(b.reason)}</a>${isHist?' <span class="pill pill-neutral" style="margin-left:6px">Histórico</span>':''}</strong><small>${escapeDate(b.from)} a ${escapeDate(b.to)} · ${b.teacher_id?safe(teacherName(b.teacher_id)):'Toda a escola'}${b.start_time?' · '+niceTime(b.start_time)+'–'+niceTime(b.end_time):' · Dia inteiro'} · <span style="font-weight:600;color:var(--text-secondary,#475569)">${countLabel}</span></small></div><div class="actions cal-block-row-actions"><button type="button" class="btn mini light cal-block-view-cal-btn" data-action="calBlockViewInCalendar" data-id="${safeAttr(b.id)}" data-date="${safeAttr(b.from)}" data-to="${safeAttr(b.to||b.from)}" data-teacher="${safeAttr(b.teacher_id||'')}">Ver no calendário</button><button type="button" class="btn mini light" data-action="calBlockDetail" data-id="${safeAttr(b.id)}">Ver detalhes</button>${control('calCancelBlock','Cancelar',`data-id="${safeAttr(b.id)}"`,'ghost')}</div></div>`;
  }).join(''):'<p class="muted">Nenhum bloqueio no período visualizado.</p>'}</section>`;
 }
 function teacherSelect(){const cur=selectedTeacher()||state.teacher;return teacherMode()?'':`<label class="cal-teacher-picker">Professor <select id="calTeacherFilter">${state.page==='slots'?'':'<option value="all">Todos</option>'}${data().teachers.filter(t=>t.active).map(t=>`<option value="${t.id}" ${cur===t.id?'selected':''}>${safe(t.name)}</option>`).join('')}</select></label>`;}
 function view(){
  if(!state.snapshot)return `<header class="page-head"><div><h1>Calendário de aulas</h1><p class="leadline">Execute a migração incremental <code>sql/14_upgrade_calendario_v6.sql</code> e atualize o painel.</p></div></header>`;
  const teacher=selectedTeacher(),upcoming=data().lessons.filter(l=>l.status==='scheduled'&&l.date===today()&&(!teacher||l.teacher_id===teacher)).length;
  const pending=data().lessons.filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher)).length;
  const totalStudents=data().students.filter(s=>!teacher||s.teacher_id===teacher).length;
  const periodDays=state.mode==='day'?[state.selected]:state.mode==='week'?Array.from({length:7},(_,i)=>shift(startOfWeek(state.selected),i)):[];
  const periodCount=data().lessons.filter(l=>l.status!=='cancelled'&&l.date&&(!teacher||l.teacher_id===teacher)&&
    (state.mode==='month'?l.date.slice(0,7)===state.selected.slice(0,7):periodDays.includes(l.date))).length;
  if(!teacherMode()&&state.page!=='agenda'){
   const section=state.page==='reschedules'?pendingView():state.page==='students'?studentsView()+legacyAdoptionView():state.page==='slots'?slotsView():state.page==='blocks'?blocksView():'';
   return `<header class="page-head"><h1>${safe(teacherPageTitle())}</h1></header><div class="cal-toolbar">${teacherSelect()}</div>${section}`;
  }
  if(isV9Active()&&v9){
   return v9.view();
  }
  return `<header class="page-head"><div><h1>${teacherMode()?'Minha agenda':'Calendário de aulas'}</h1></div></header>
  <div class="cal-metrics"><div><strong>${upcoming}</strong><span>Aulas hoje</span></div><div><strong>${periodCount}</strong><span>Aulas ${state.mode==='day'?'no dia':state.mode==='week'?'na semana':'no mês'}</span></div><div><strong>${totalStudents}</strong><span>Alunos vinculados</span></div><div class="${pending?'cal-attention':''}"><strong>${pending}</strong><span>Aulas a reagendar</span></div></div>
  <div class="cal-toolbar">${teacherSelect()}${control('calNewOneOff',`${navIcon('plus')} Horário avulso`,'','light')}<button type="button" class="btn mini light" data-action="calSwitchToV9" style="margin-left:auto" title="Usar o calendário novo (padrão)">Usar o calendário novo</button><div class="cal-switcher">${[['day','Dia'],['week','Semana'],['month','Mês']].map(([k,n])=>`<button type="button" class="${state.mode===k?'selected':''}" data-action="calMode" data-mode="${k}">${n}</button>`).join('')}</div><div class="cal-nav">${control('calPrev','‹','','ghost')}${control('calToday','Hoje','','ghost')}${control('calNext','›','','ghost')}<b>${safe(state.mode==='day'?dateBR(state.selected):state.mode==='week'?weekRangeLabel(startOfWeek(state.selected)):monthLabel(state.selected))}</b></div></div>
  <section class="panel cal-calendar">${state.mode==='day'?dayView():state.mode==='month'?monthView():weekView()}</section>
  `;
 }
 function teacherSettingsView(){
  const name=data().teachers.find(t=>t.id===ui.teacherId)?.name||ui.user?.user_metadata?.full_name||'';
  const isV9=isV9Active();
  const v9Switcher=`<div class="field" style="margin-top:20px;padding-top:16px;border-top:1px solid var(--border-color,#e2e8f0)"><label><span>Visualização do Calendário</span></label><p class="small muted" style="margin:4px 0 10px 0">${isV9?'O calendário novo é o padrão atual (Dia, Semana, Mês e Ano). Você pode voltar temporariamente ao calendário clássico abaixo.':'Você está usando o calendário clássico. Clique abaixo para voltar ao calendário novo (padrão).'}</p><button type="button" class="btn light mini" data-action="${isV9?'calSwitchToClassic':'calSwitchToV9'}">${isV9?'Voltar ao calendário clássico':'Usar o calendário novo'}</button></div>`;
  return `<section class="panel cal-section"><div class="panel-head"><h2>Configurações</h2></div><div class="cal-settings-layout"><nav class="cal-settings-nav"><button type="button" class="${state.settingsTab==='profile'?'selected':''}" data-action="calTeacherSettingsTab" data-tab="profile">Minha conta</button><button type="button" class="${state.settingsTab==='security'?'selected':''}" data-action="calTeacherSettingsTab" data-tab="security">Senha</button></nav><div class="cal-settings-body">${state.settingsTab==='security'?`<form id="profilePasswordForm" class="license-form"><label class="field"><span>Nova senha</span><input type="password" name="password" autocomplete="new-password" minlength="8" required></label><label class="field"><span>Confirmar nova senha</span><input type="password" name="password_confirm" autocomplete="new-password" minlength="8" required></label><div class="form-footer"><button class="btn" type="submit">Atualizar senha</button><button type="button" class="btn ghost" data-action="calSendPasswordRecovery">Receber link por e-mail</button></div></form>`:`<form id="profileForm" class="license-form"><label class="field"><span>Nome</span><input name="full_name" value="${safe(name)}" required></label><label class="field"><span>E-mail</span><input type="email" value="${safe(ui.user?.email||'')}" disabled></label>${v9Switcher}<div class="form-footer"><button class="btn">Salvar alterações</button></div></form>`}</div></div></section>`;
 }
 function teacherPageView(){
  const teacher=selectedTeacher(),upcoming=data().lessons.filter(l=>l.status==='scheduled'&&l.date===today()&&(!teacher||l.teacher_id===teacher)).length;
  const pending=data().lessons.filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher)).length;
  const totalStudents=data().students.filter(s=>!teacher||s.teacher_id===teacher).length;
  const periodDays=state.mode==='day'?[state.selected]:state.mode==='week'?Array.from({length:7},(_,i)=>shift(startOfWeek(state.selected),i)):[];
  const periodCount=data().lessons.filter(l=>l.status!=='cancelled'&&l.date&&(!teacher||l.teacher_id===teacher)&&
    (state.mode==='month'?l.date.slice(0,7)===state.selected.slice(0,7):periodDays.includes(l.date))).length;
  if(state.page==='reschedules')return pendingView();
  if(state.page==='students')return studentsView();
  if(state.page==='student-profile')return studentProfileView(false);
  if(state.page==='slots')return slotsView();
  if(state.page==='blocks')return blocksView();
  if(state.page==='settings')return teacherSettingsView();
  if(isV9Active()&&v9){
   return v9.view();
  }
  return `<header class="page-head"><div><h1>Minha agenda</h1></div></header><div class="cal-metrics"><div><strong>${upcoming}</strong><span>Aulas hoje</span></div><div><strong>${periodCount}</strong><span>Aulas ${state.mode==='day'?'no dia':state.mode==='week'?'na semana':'no mês'}</span></div><div><strong>${totalStudents}</strong><span>Meus alunos</span></div><div class="${pending?'cal-attention':''}"><strong>${pending}</strong><span>Reagendamentos</span></div></div><div class="cal-toolbar">${control('calNewOneOff',`${navIcon('plus')} Horário avulso`,'','light')}<button type="button" class="btn mini light" data-action="calSwitchToV9" style="margin-left:auto" title="Usar o calendário novo (padrão)">Usar o calendário novo</button><div class="cal-switcher">${[['day','Dia'],['week','Semana'],['month','Mês']].map(([k,n])=>`<button type="button" class="${state.mode===k?'selected':''}" data-action="calMode" data-mode="${k}">${n}</button>`).join('')}</div><div class="cal-nav">${control('calPrev','‹','','ghost')}${control('calToday','Hoje','','ghost')}${control('calNext','›','','ghost')}<b>${safe(state.mode==='day'?dateBR(state.selected):state.mode==='week'?weekRangeLabel(startOfWeek(state.selected)):monthLabel(state.selected))}</b></div></div><section class="panel cal-calendar">${state.mode==='day'?dayView():state.mode==='month'?monthView():weekView()}</section>`;
 }
 function renderCalendar(){if(teacherMode()){document.getElementById('app').innerHTML=teacherShell();document.getElementById('pageContent').innerHTML=teacherPageView();}else{render();}}
 async function reload(){if(v9&&typeof v9.invalidateCaches==='function')v9.invalidateCaches();if(!teacherMode())await refresh();await load();if(state.page==='blocks'||state.customBlocksList)await loadHistoricalBlocks();if(state.studentId&&state.studentProfile){await openStudent(state.studentId,false);}renderCalendar();}
 async function reloadCalendarOnly(){if(v9&&typeof v9.invalidateCaches==='function')v9.invalidateCaches();await load();if(state.page==='blocks'||state.customBlocksList)await loadHistoricalBlocks();if(state.studentId&&state.studentProfile){await openStudent(state.studentId,false);}renderCalendar();}

 function getFormPicker(teacherId,startDate,includeManualEnd=false,selectedIds=[],compact=false,excludeStudentIds=[]){
  if(!teacherId)return `<div class="cal-enrollment" data-teacher=""><p class="muted">Selecione o professor responsável.</p></div>`;
  const slots=data().slots.filter(x=>x.teacher_id===teacherId&&x.active&&x.slot_date===null).sort((a,b)=>a.weekday-b.weekday||a.time.localeCompare(b.time));
  const excl=Array.isArray(excludeStudentIds)?excludeStudentIds.filter(Boolean):[];
  const roster=(data().roster||[]).filter(r=>r.teacher_id===teacherId&&(!excl.length||!excl.includes(r.student_id)));
  const occupied=roster.map(r=>r.slot_id);
  const chosen=(Array.isArray(selectedIds)?selectedIds:[]).filter(id=>slots.some(s=>s.id===id));
  if(!chosen.length&&slots.length===1&&!occupied.includes(slots[0].id))chosen.push(slots[0].id);
  if(!slots.length)return `<div class="cal-enrollment" data-teacher="${safeAttr(teacherId)}" data-no-slots="1"><p class="muted">Professor sem horários disponíveis. Cadastre a grade semanal antes de continuar.</p></div>`;
  const locked=includeManualEnd&&chosen.length>0;
  const conflicts=roster.filter(r=>chosen.includes(r.slot_id));
  return `<div class="cal-enrollment" data-teacher="${safeAttr(teacherId)}" data-original-slots="${safeAttr(chosen.join(','))}"><div class="cal-picker-title"><h3 class="form-section">Horários semanais</h3>${locked?'<button type="button" class="btn mini light" data-action="calUnlockSchedule">Alterar horários</button>':''}</div>${weeklyPickerMarkup(slots,{name:'cal_slot',selected:chosen,occupied,locked})}${conflicts.length?'<p class="notice">Um horário pré-selecionado já está ocupado. Altere a seleção antes de criar a matrícula.</p>':''}${compact?'':`<label class="field"><span>Início da agenda</span><input type="date" name="cal_start_date" value="${safe(startDate||today())}" required></label>`}${includeManualEnd?`<label class="field"><span>Data final do contrato (opcional)</span><input type="date" name="cal_manual_end" min="${safe(startDate||today())}"></label>`:''}<div class="cal-preview"><button class="btn mini light" type="button" data-action="calPreview">Calcular última aula</button><span data-cal-result class="muted" aria-live="polite"></span></div></div>`;
 }

 function slotIdForSchedule(item,selectedIds=[]){
  const slot=data().slots.find(s=>selectedIds.includes(s.id)&&s.weekday===Number(item.day)&&niceTime(s.time)===niceTime(item.time));
  return slot?.id||null;
 }
 function updateFormPicker(form){
  const host=form.querySelector('#calPickerHost');if(!host)return;
  const id=form.elements.teacher_id?.value||form.querySelector('.cal-enrollment')?.dataset.teacher;
  const start=form.elements.start_date?.value||form.elements.cal_start_date?.value||today();
  const isCompact=form.id==='interviewForm'||form.id==='manualEnrollmentForm'||form.id==='crmLeadFicheForm'||form.id==='renewForm'||form.id==='contractAddendumForm';
  const excl=[form.dataset?.student,form.elements?.student2_id?.value].filter(Boolean);
  host.innerHTML=getFormPicker(id,start,false,[],isCompact,excl);
  updateWeeklyPickerIndicators(form);
  if(form.elements.enrollment_mode?.value==='recurrence'){
   const btn=host.querySelector('[data-action="calPreview"]');if(btn)btn.textContent='Calcular total de aulas';
   const out=host.querySelector('[data-cal-result]');
   const hasEnd=Boolean(form.elements.end_date?.value);
   if(out)out.textContent=hasEnd?'Selecione pelo menos um horário semanal do professor para calcular.':'Selecione os horários semanais e defina a data final do contrato.';
  }
 }
 function studentSchedulePicker(teacherId,selectedIds=[]){
  if(!teacherId)return '<div class="notice" style="margin-top:8px"><p class="muted">Professor não selecionado ("Definir depois"). Os horários semanais poderão ser definidos ao matricular o aluno ou diretamente na agenda do professor.</p></div>';
  const slots=data().slots.filter(s=>s.teacher_id===teacherId&&s.active&&s.slot_date===null).sort((a,b)=>a.weekday-b.weekday||a.time.localeCompare(b.time));
  if(!slots.length)return '<div class="notice" style="margin-top:8px"><p class="muted">Este professor ainda não possui horários cadastrados na grade semanal. Você pode salvar o aluno agora e definir os horários depois.</p></div>';
  const chosen=(Array.isArray(selectedIds)?selectedIds:[]).filter(id=>slots.some(s=>s.id===id));
  const roster=(data().roster||[]).filter(r=>r.teacher_id===teacherId);
  const occupied=roster.map(r=>r.slot_id);
  return weeklyPickerMarkup(slots,{name:'cal_slot',selected:chosen,occupied:occupied,limit:0});
 }
 async function plan(form,terms){
  const part=form.querySelector('.cal-enrollment');const teacherId=part?.dataset.teacher||terms.teacher_id;
  if(!part||part.dataset.noSlots==='1')throw new Error('Antes de matricular, cadastre os horários semanais do professor e escolha os horários do aluno.');
  const checked=[...part.querySelectorAll('input[name="cal_slot"]:checked')];
  if(!checked.length)throw new Error('Selecione pelo menos um horário na agenda do professor.');
  const isOngoing=form.elements.enrollment_origin?.value==='ongoing'||terms.enrollment_origin==='ongoing'||Boolean(terms.ongoing);
  const mode=form.elements.enrollment_mode?.value||terms.enrollment_mode||'package';
  const expected=Number(form.elements.weekly_frequency?.value||form.dataset?.weeklyFrequency||terms.weekly_frequency||0);
  if(!isOngoing&&mode!=='recurrence'&&expected>0&&checked.length!==expected)throw new Error(`Este pacote permite ${expected} aula(s) por semana. Selecione exatamente ${expected} horário(s).`);
  const slots=checked.map(c=>data().slots.find(s=>s.id===c.value));
  if(slots.some(s=>!s||s.teacher_id!==teacherId))throw new Error('Horário fora da agenda do professor selecionado');
  const origContract=form.dataset?.original?lookup('contracts',form.dataset.original):null;
  const allowedStudents=[form.dataset?.student,form.elements?.student2_id?.value,terms.student_id,terms.student2_id,origContract?.student_id,origContract?.student2_id].filter(Boolean);
  const originalContractId=form.dataset?.original||form.dataset?.contractId||null;
  const rosterConflicts=(data().roster||[]).filter(r=>r.teacher_id===teacherId&&checked.some(c=>c.value===r.slot_id)&&(!originalContractId||r.contract_id!==originalContractId)&&(!allowedStudents.length||!allowedStudents.includes(r.student_id)));
  if(rosterConflicts.length)throw new Error('Um horário pré-selecionado já está ocupado. Altere a seleção antes de criar a matrícula.');
  const start=isOngoing?(form.elements.schedule_from_date?.value||terms.schedule_from_date||today()):(form.elements.cal_start_date?.value||form.elements.start_date?.value||terms.start_date);
  const rawManual=form.elements.end_date||form.elements.cal_manual_end;
  const endDate=rawManual?.value||terms.end_date||null;
  if(mode==='recurrence'&&!endDate)throw new Error('Informe a data final do contrato para matrículas por recorrência.');
  if(isOngoing&&!endDate)throw new Error('Informe a data final do contrato.');
  const count=isOngoing?Number(form.elements.remaining_lessons?.value??terms.remaining_lessons??terms.lessons_count):(mode==='recurrence'?null:Number(terms.lessons_count||form.elements.lessons_count?.value));
  const previewMode=isOngoing?'ongoing':mode;
  let preview;
  try{
   preview=await call('calendar_preview',{p_school:school(),p_teacher:teacherId,p_start:start,p_count:count,p_slots:checked.map(c=>c.value),p_end_date:endDate,p_mode:previewMode});
  }catch(_retry){
   preview=await call('calendar_preview',{p_school:school(),p_teacher:teacherId,p_start:start,p_count:count,p_slots:checked.map(c=>c.value),p_end_date:endDate,p_mode:previewMode});
  }
  const adjusted=mode==='recurrence'?(isOngoing?endDate:preview.end_date):(isOngoing?endDate:(rawManual?.dataset.calManualEdited==='1'?rawManual.value:preview.end_date));
  if(!isOngoing&&adjusted<preview.end_date)throw new Error('A data final escolhida é anterior à última aula. Ajuste-a ou altere os horários.');
  const normalized={...terms,enrollment_mode:mode,lessons_count:isOngoing?(Number(form.elements.lessons_count?.value)||preview.total):preview.total,teacher_id:teacherId,teacher_name:teacherName(teacherId),start_date:isOngoing?(form.elements.start_date?.value||terms.start_date):start,end_date:adjusted,
   lesson_schedule:slots.map(s=>({day:s.weekday,time:s.time,duration_minutes:s.duration})),weekly_days:slots.map(s=>s.weekday),
   weekly_frequency:slots.length,lesson_time:slots[0].time,
   calendar_v6:{slot_ids:checked.map(c=>c.value),calculated_end:preview.end_date}};
  return {terms:normalized,preview};
 }
 async function applyTerms(form,terms){return (await plan(form,terms)).terms;}
 async function ensureEnrollmentDates(form){const button=form?.querySelector('[data-action="calPreview"]');if(!button)throw new Error('Selecione o professor e os horários da agenda antes de matricular.');await previewForm(button,true);}
 async function autoPreview(form){
  if(!form)return;
  const part=form.querySelector('.cal-enrollment');if(!part)return;
  const out=part.querySelector('[data-cal-result]');
  const mode=form.elements.enrollment_mode?.value||'package';
  const checked=[...part.querySelectorAll('input[name="cal_slot"]:checked')];
  const start=form.elements.cal_start_date?.value||form.elements.start_date?.value||today();
  if(!start||!/^2\d{3}-\d{2}-\d{2}$/.test(start))return;
  if(mode==='recurrence'){
   const endDate=form.elements.end_date?.value||form.elements.cal_manual_end?.value;
   if(!checked.length){
    if(out)out.textContent='Selecione pelo menos um horário semanal do professor para calcular.';
    return;
   }
   if(!endDate||!/^2\d{3}-\d{2}-\d{2}$/.test(endDate)||endDate<start){
    if(out)out.textContent='Informe uma data de término igual ou posterior ao início para calcular o total de aulas.';
    return;
   }
  }else{
   const i=lookup('interviews',db.interviews?.find(x=>x.lead_id===form.dataset?.lead)?.id);
   const count=form.id==='calAdoptLegacyForm'?Number(form.dataset.total)-Number(form.elements.completed_before?.value||0):Number(form.elements.lessons_count?.value||i?.lessons_count||0);
   if(!checked.length||!(count>=1&&count<=500))return;
  }
  const btn=form.querySelector('[data-action="calPreview"]');if(!btn)return;
  try{await previewForm(btn,true);}catch(e){if(out)out.textContent=e.message||String(e);}
 }
 async function previewForm(btn,silent=false){
  const f=btn.closest('form');if(!f)return;
  const i=lookup('interviews',db.interviews.find(x=>x.lead_id===f.dataset.lead)?.id);
  const mode=f.elements.enrollment_mode?.value||'package';
  const count=f.id==='calAdoptLegacyForm'?Number(f.dataset.total)-Number(f.elements.completed_before.value):+(f.elements.lessons_count?.value||i?.lessons_count||0);
  const teacherId=f.elements.teacher_id?.value||f.querySelector('.cal-enrollment')?.dataset.teacher;
  const start=f.elements.cal_start_date?.value||f.elements.start_date?.value||today();
  const endDate=f.elements.end_date?.value||f.elements.cal_manual_end?.value||null;
  if(mode==='recurrence'&&!endDate){
   const msg='Informe a data de término do contrato para calcular as aulas.';
   const out=f.querySelector('[data-cal-result]');if(out)out.textContent=msg;
   if(!silent)toast(msg,true);
   return;
  }
  const {preview}=await plan(f,{teacher_id:teacherId,start_date:start,lessons_count:count,enrollment_mode:mode,end_date:endDate});
  if(!preview)return toast('Configure os horários fixos do professor para calcular a agenda.',true);
  const out=f.querySelector('[data-cal-result]');
  const isOngoing=f.elements.enrollment_origin?.value==='ongoing'||f.dataset.ongoing==='1';
  if(mode==='recurrence'&&!isOngoing){
   if(out)out.textContent=`✓ ${preview.total} aulas calculadas • última aula em ${dateBR(preview.end_date)}`;
   if(f.elements.lessons_count){f.elements.lessons_count.value=preview.total;}
   if(f.elements.weekly_frequency){
    const checked=f.querySelectorAll('input[name="cal_slot"]:checked').length;
    f.elements.weekly_frequency.value=checked||1;
   }
  }else{
   if(isOngoing){
    const overflow=preview.overflow_count??preview.overflow??0;
    const overflowText=overflow>0?` • ⚠ ${overflow} aula(s) excedem o término`:'' ;
    const cutDate=f.elements.schedule_from_date?.value||today();
    if(out)out.textContent=`${preview.total} aulas a agendar a partir de ${dateBR(cutDate)} • última aula em ${dateBR(preview.end_date)}${overflowText}`;
   }else{
    if(out)out.textContent=`${preview.total} aulas • última aula em ${dateBR(preview.end_date)}`;
    const el=f.elements.end_date||f.elements.cal_manual_end;
    if(el&&el.dataset.calManualEdited!=='1'){el.value=preview.end_date;el.dataset.calManualEdited='0';}
   }
  }
  try{f.dispatchEvent(new CustomEvent('campanella:preview-updated',{bubbles:true}));}catch(_){}
  if(!silent)toast(mode==='recurrence'?`Calculadas ${preview.total} aulas até ${dateBR(preview.end_date)}.`:'Datas calculadas com recessos e indisponibilidades.');
 }
 function teacherOptions(includeAll=false){
  const items=teacherMode()?data().teachers.filter(t=>t.id===ui.teacherId):data().teachers.filter(t=>t.active);
  return (includeAll?'<option value="">Toda a escola</option>':'')+items.map(t=>`<option value="${t.id}" ${selectedTeacher()===t.id?'selected':''}>${safe(t.name)}</option>`).join('');
 }
 function newSlot(preset={}){
  if(!data().teachers.length)throw new Error('Cadastre um professor antes de definir horários.');
  const single=preset.kind==='single';
  const weekday=Number.isInteger(preset.weekday)?preset.weekday:1;
  const date=preset.date||state.selected||today();
  const dayField=single?`<label class="field"><span>Data do horário avulso</span><input name="slot_date" type="date" value="${safeAttr(date)}" required></label>`:
   `<label class="field"><span>Dia da semana</span><select name="weekday">${weekNames.map((x,i)=>`<option value="${i}" ${i===weekday?'selected':''}>${x}</option>`).join('')}</select></label>`;
  const bulkBanner=!single?`<div class="cal-bulk-banner"><div><strong>Quer cadastrar vários horários de uma vez?</strong><span>Defina primeiro e último horário, dias da semana e intervalos automaticamente.</span></div><button type="button" class="btn mini light" data-action="calNewBulkSlots">Cadastrar em lote →</button></div>`:'';
  showModal(`<div class="eyebrow">${single?'Agenda · horário avulso':'Horários · grade semanal'}</div><h2>${single?'Criar horário avulso':'Adicionar horário fixo'}</h2>${bulkBanner}<form id="calSlotForm" data-kind="${single?'single':'weekly'}"><div class="form-grid"><label class="field"><span>Professor</span><select name="teacher_id" ${teacherMode()?'disabled':''}>${teacherOptions()}</select></label>${dayField}<label class="field"><span>Início</span><input name="start_time" type="time" value="${safeAttr(preset.time||'09:00')}" required></label><label class="field"><span>Duração (minutos)</span><input name="duration" type="number" min="15" max="240" step="5" value="60" required></label></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Criar horário</button></div></form>`);
 }
 function computeBulkSlotPlan({teacherId,firstTime,lastTime,duration,interval,weekdays}){
  if(!teacherId)return {error:'Selecione um professor para cadastrar os horários.',times:[],toCreate:[],skipped:[],weekdays:[]};
  const cleanDays=[...new Set((Array.isArray(weekdays)?weekdays:[]).map(Number).filter(d=>Number.isInteger(d)&&d>=0&&d<=6))];
  if(!cleanDays.length)return {error:'Selecione pelo menos um dia da semana disponível.',times:[],toCreate:[],skipped:[],weekdays:[]};
  const startMin=asMinutes(firstTime),endMin=asMinutes(lastTime);
  if(startMin==null||endMin==null||Number.isNaN(startMin)||Number.isNaN(endMin))return {error:'Informe o primeiro e o último horário.',times:[],toCreate:[],skipped:[],weekdays:cleanDays};
  const dur=Number(duration),gap=Number(interval??0);
  if(!Number.isFinite(dur)||dur<15||dur>240)return {error:'O tempo de aula deve ter entre 15 e 240 minutos.',times:[],toCreate:[],skipped:[],weekdays:cleanDays};
  if(!Number.isFinite(gap)||gap<0||gap>240)return {error:'O intervalo entre aulas deve ter entre 0 e 240 minutos.',times:[],toCreate:[],skipped:[],weekdays:cleanDays};
  if(endMin<startMin)return {error:'O último horário deve ser igual ou posterior ao primeiro horário.',times:[],toCreate:[],skipped:[],weekdays:cleanDays};
  const step=dur+gap,times=[];
  for(let t=startMin;t<=endMin&&t+dur<=24*60;t+=step){
   const hh=String(Math.floor(t/60)).padStart(2,'0'),mm=String(t%60).padStart(2,'0');
   const endT=t+dur,endHH=String(Math.floor(endT/60)).padStart(2,'0'),endMM=String(endT%60).padStart(2,'0');
   times.push({startMin:t,endMin:endT,time:`${hh}:${mm}`,endTime:`${endHH}:${endMM}`});
  }
  if(!times.length)return {error:'Nenhum horário pôde ser gerado dentro desse período.',times:[],toCreate:[],skipped:[],weekdays:cleanDays};
  const existing=data().slots.filter(s=>s.active&&s.slot_date===null&&s.teacher_id===teacherId);
  const toCreate=[],skipped=[];
  for(const day of cleanDays){
   for(const slot of times){
    const conflict=existing.some(s=>{
     if(Number(s.weekday)!==day)return false;
     const sStart=asMinutes(s.time),sEnd=sStart+Number(s.duration||60);
     return sStart<slot.endMin&&slot.startMin<sEnd;
    });
    if(conflict)skipped.push({weekday:day,...slot,duration:dur});
    else toCreate.push({weekday:day,...slot,duration:dur});
   }
  }
  return {error:null,times,toCreate,skipped,weekdays:cleanDays,duration:dur,interval:gap};
 }
 function bulkSlotPreviewMarkup(plan){
  if(plan.error)return `<div class="cal-bulk-preview is-warning"><span>${safe(plan.error)}</span></div>`;
  const pills=plan.times.map(t=>`<span class="cal-bulk-time-pill">${safe(t.time)}–${safe(t.endTime)}</span>`).join('');
  if(!plan.toCreate.length){
   return `<div class="cal-bulk-preview is-warning"><div class="cal-bulk-time-list">${pills}</div><p class="cal-bulk-summary">Todos os <strong>${plan.skipped.length} horário(s)</strong> deste intervalo já estão cadastrados ou conflitam com horários existentes.</p></div>`;
  }
  return `<div class="cal-bulk-preview"><div class="cal-bulk-preview-head"><strong>Horários por dia (${plan.times.length})</strong><span>${plan.duration} min de aula${plan.interval?` · ${plan.interval} min de intervalo`:' · sem intervalo'}</span></div><div class="cal-bulk-time-list">${pills}</div><p class="cal-bulk-summary">Serão cadastrados <strong>${plan.toCreate.length} horário(s)</strong> (${plan.times.length} por dia × ${plan.weekdays.length} dia(s) da semana)${plan.skipped.length?` · <span class="muted">${plan.skipped.length} já existente(s) não serão duplicados</span>`:''}.</p></div>`;
 }
 function extractBulkFormValues(f){
  const v=f?.elements||{};
  const teacherId=teacherMode()?ui.teacherId:(v.teacher_id?.value||selectedTeacher()||data().teachers.find(t=>t.active)?.id);
  let weekdays=[];
  if(typeof f?.querySelectorAll==='function'){
   weekdays=[...f.querySelectorAll('input[name="bulk_weekday"]:checked')].map(el=>Number(el.value));
  }else if(Array.isArray(f?.weekdays)){
   weekdays=f.weekdays.map(Number);
  }else if(Array.isArray(v.bulk_weekday)){
   weekdays=v.bulk_weekday.filter(el=>el.checked!==false).map(el=>Number(el.value??el));
  }
  return {
   teacherId,
   firstTime:v.first_time?.value||'',
   lastTime:v.last_time?.value||'',
   duration:Number(v.duration?.value||0),
   interval:Number(v.interval?.value??0),
   weekdays
  };
 }
 function updateBulkSlotPreview(f){
  if(!f||f.id!=='calBulkSlotForm')return;
  const plan=computeBulkSlotPlan(extractBulkFormValues(f));
  const host=f.querySelector?.('#calBulkPreview');
  if(host)host.innerHTML=bulkSlotPreviewMarkup(plan);
  const submitBtn=f.querySelector?.('button[type="submit"]');
  if(submitBtn){
   submitBtn.disabled=!!plan.error||!plan.toCreate.length;
   submitBtn.textContent=plan.toCreate.length?`Cadastrar ${plan.toCreate.length} horário(s)`:'Cadastrar horários';
  }
 }
 function newBulkSlots(preset={}){
  if(!data().teachers.length)throw new Error('Cadastre um professor antes de definir horários.');
  const defaultTeacher=teacherMode()?ui.teacherId:(selectedTeacher()||data().teachers.find(t=>t.active)?.id);
  const firstTime=preset.first_time||'08:00';
  const lastTime=preset.last_time||'18:00';
  const duration=Number(preset.duration||60);
  const interval=Number(preset.interval??0);
  const defaultDays=Array.isArray(preset.weekdays)&&preset.weekdays.length?preset.weekdays.map(Number):[1,2,3,4,5];
  const order=[1,2,3,4,5,6,0];
  const initialPlan=computeBulkSlotPlan({teacherId:defaultTeacher,firstTime,lastTime,duration,interval,weekdays:defaultDays});
  showModal(`<div class="eyebrow">Horários · grade semanal</div><h2>Cadastrar horários em lote</h2><p class="modal-intro">Preencha o primeiro e o último horário do dia, os dias disponíveis, o tempo de aula e o intervalo entre aulas para gerar toda a grade de uma só vez.</p><form id="calBulkSlotForm"><div class="form-grid"><label class="field wide"><span>Professor</span><select name="teacher_id" ${teacherMode()?'disabled':''}>${teacherOptions()}</select></label><label class="field"><span>Primeiro horário</span><input name="first_time" type="time" value="${safeAttr(firstTime)}" required></label><label class="field"><span>Último horário</span><input name="last_time" type="time" value="${safeAttr(lastTime)}" required></label><label class="field"><span>Tempo de aula (minutos)</span><input name="duration" type="number" min="15" max="240" step="5" value="${duration}" required></label><label class="field"><span>Intervalo entre aulas (minutos)</span><input name="interval" type="number" min="0" max="240" step="5" value="${interval}" required></label><div class="field wide"><div class="cal-bulk-days-header"><span>Dias da semana disponíveis</span><div class="cal-bulk-days-quick"><button type="button" class="btn mini ghost" data-action="calBulkSelectAllDays">Todos</button><button type="button" class="btn mini ghost" data-action="calBulkSelectWorkDays">Seg–Sex</button><button type="button" class="btn mini ghost" data-action="calBulkClearDays">Limpar</button></div></div><div class="cal-bulk-weekdays" role="group" aria-label="Dias da semana disponíveis">${order.map(day=>`<label class="cal-bulk-day-chip"><input type="checkbox" name="bulk_weekday" value="${day}" ${defaultDays.includes(day)?'checked':''}><span>${safe(weekNames[day])}</span></label>`).join('')}</div></div></div><div id="calBulkPreview">${bulkSlotPreviewMarkup(initialPlan)}</div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit" ${initialPlan.error||!initialPlan.toCreate.length?'disabled':''}>${initialPlan.toCreate.length?`Cadastrar ${initialPlan.toCreate.length} horário(s)`:'Cadastrar horários'}</button></div></form>`);
 }
 function newBlock(defaultFrom=today(),defaultTo=today(),defaultTeacher=null){
  const tId=defaultTeacher!==null?defaultTeacher:(teacherMode()?ui.teacherId:null);
  showModal(`<div class="eyebrow">Agenda V6</div><h2>Novo bloqueio</h2><p class="modal-intro">Bloqueie períodos letivos ou individuais. <b>Datas passadas são aceitas</b> para registrar recessos e férias históricos.</p><form id="calBlockForm"><div class="form-grid"><label class="field wide"><span>Quem será afetado?</span><select name="teacher_id" ${teacherMode()?'disabled':''}>${teacherOptions(!teacherMode(),tId)}</select></label><label class="field"><span>Início</span><input name="from" type="date" value="${safeAttr(defaultFrom)}" required></label><label class="field"><span>Fim</span><input name="to" type="date" value="${safeAttr(defaultTo)}" required></label><label class="field"><span>Hora inicial (opcional)</span><input name="start_time" type="time"></label><label class="field"><span>Hora final (opcional)</span><input name="end_time" type="time"></label><label class="field wide"><span>Motivo</span><select name="reason_preset">${blockReasons.map(x=>`<option value="${x}">${x}</option>`).join('')}</select></label><label class="field wide" data-custom-reason style="display:none"><span>Descreva o motivo</span><input name="reason_custom" maxlength="140" placeholder="Ex.: reunião pedagógica"></label></div><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Ver impacto e bloquear</button></div></form>`);
 }
 async function reschedule(id,initialDate=null){
  const l=lessonById(id);if(!l)throw new Error('Aula não encontrada.');
  const fallback=l.date&&l.date>=today()?l.date:today();
  state.rescheduleLesson=l;state.rescheduleDate=initialDate&&initialDate>=today()?initialDate:fallback;state.rescheduleChoice=null;state.rescheduleNote='';
  await loadRescheduleWeek();renderRescheduleModal();
 }
 async function loadRescheduleWeek(){
  const l=state.rescheduleLesson;if(!l)return;
  const from=startOfWeek(state.rescheduleDate);
  state.rescheduleSnapshot=await call('calendar_overview',{p_school:school(),p_teacher:l.teacher_id,p_from:from,p_to:shift(from,6)});
 }
 function renderRescheduleModal(){
  const l=state.rescheduleLesson;if(!l)return;
  const snapshot=state.rescheduleSnapshot||{slots:[],lessons:[],blocks:[]};
  const first=startOfWeek(state.rescheduleDate),dates=Array.from({length:7},(_,i)=>shift(first,i));
  const slots=(snapshot.slots||[]).filter(s=>s.active&&s.teacher_id===l.teacher_id);
  const lessons=(snapshot.lessons||[]).filter(x=>x.id!==l.id&&x.teacher_id===l.teacher_id&&x.date&&['scheduled','reserved','completed','absent_consumed'].includes(x.status));
  const interviews=(snapshot.interviews||[]).filter(a=>a.teacher_id===l.teacher_id&&a.date&&a.state==='scheduled');
  const blocks=snapshot.blocks||[],rangeStart=7*60,rangeEnd=22*60,oneHour=52,height=(rangeEnd-rangeStart)/60*oneHour;
  const overlapping=(d,t,duration)=>lessons.some(x=>x.date===d&&asMinutes(x.time)<t+duration&&t<asMinutes(x.time)+Number(x.duration||60))||interviews.some(a=>a.date===d&&asMinutes(a.time)<t+duration&&t<asMinutes(a.time)+Number(a.duration||30));
  const columns=dates.map(d=>{
   const day=Number(parse(d).getDay()),full=blocks.some(b=>d>=b.from&&d<=b.to&&(!b.teacher_id||b.teacher_id===l.teacher_id)&&isFullDayBlock(b));
   const part=blocks.filter(b=>d>=b.from&&d<=b.to&&(!b.teacher_id||b.teacher_id===l.teacher_id)&&!isFullDayBlock(b));
   const datedSlots=slots.filter(s=>(s.slot_date===d||s.slot_date===null&&s.weekday===day));
   const events=datedSlots.map(s=>{
    const t=asMinutes(s.time),top=(t-rangeStart)/60*oneHour,high=Math.max(24,Number(s.duration)/60*oneHour-2);
    const busy=overlapping(d,t,Number(s.duration)),blocked=full||part.some(b=>t<asMinutes(b.end_time)&&t+Number(s.duration)>asMinutes(b.start_time)),past=d<today(),same=l.date===d&&niceTime(l.time)===niceTime(s.time),available=!busy&&!blocked&&!past&&!same;
    const chosen=state.rescheduleChoice?.date===d&&state.rescheduleChoice?.time===niceTime(s.time);
    const label=same?'Atual':busy?'Ocupado':blocked?'Bloqueado':past?'Passado':'Livre';
    const durLabel=Number(s.duration)!==Number(l.duration)?` · ${Number(s.duration)}m`:'';
    return `<div class="cal-reschedule-item ${chosen?'selected':available?'available':'unavailable'}" style="top:${top}px;height:${high}px"><button type="button" ${!available?'disabled':''} data-action="calRescheduleSelect" data-date="${d}" data-time="${safeAttr(niceTime(s.time))}" data-duration="${Number(s.duration)}" aria-pressed="${chosen?'true':'false'}"><strong>${safe(niceTime(s.time))}</strong><small>${safe(label)}${durLabel}</small></button></div>`;
   }).join('');
   const busyBlocks=[...lessons.filter(x=>x.date===d).map(x=>({time:x.time,duration:x.duration||60,label:'Ocupado'})),...interviews.filter(a=>a.date===d).map(a=>({time:a.time,duration:a.duration||30,label:'Entrevista'}))].map(x=>{const t=asMinutes(x.time),top=(t-rangeStart)/60*oneHour,high=Math.max(24,Number(x.duration||60)/60*oneHour-2);return `<div class="cal-reschedule-busy" style="top:${top}px;height:${high}px" title="${safeAttr(x.label)}"><span>${safe(niceTime(x.time))}</span><small>${safe(x.label)}</small></div>`;}).join('');
   return `<div class="cal-reschedule-day ${full?'is-blocked':''}" style="height:${height}px">${Array.from({length:(rangeEnd-rangeStart)/60},()=>'<div class="cal-wpicker-rule"></div>').join('')}${busyBlocks}${events}</div>`;
  }).join('');
  showModal(`<div class="cal-reschedule-modal"><div class="eyebrow">Reagendamento individual</div><h2>${safe(l.student_name)} · aula ${l.lesson_number}</h2><p class="muted">${safe(teacherName(l.teacher_id))} · ${Number(l.duration)} min · ${l.original_date?dateBR(l.original_date):l.date?dateBR(l.date):'Data pendente'}</p><div class="cal-skip-banner"><div><strong>Prefere apenas pular esta data?</strong><small>A aula desta data será pulada e uma nova aula será adicionada automaticamente ao final do pacote, respeitando o dia da semana e o horário habituais do aluno.</small></div><button type="button" class="btn mini light" data-action="calSkipLesson" data-id="${safeAttr(l.id)}">Pular data (jogar p/ o final)</button></div><div class="cal-reschedule-toolbar"><button type="button" class="btn mini ghost" data-action="calReschedulePrev" aria-label="Semana anterior">‹</button><strong>${dateBR(first)} — ${dateBR(shift(first,6))}</strong><button type="button" class="btn mini ghost" data-action="calRescheduleNext" aria-label="Próxima semana">›</button><button type="button" class="btn mini light" data-action="calRescheduleNextMonth">Próximo mês</button></div><form id="calRescheduleForm" data-id="${safeAttr(l.id)}"><div class="cal-wpicker-legend"><span><i class="cal-wpicker-dot available"></i> Livre</span><span><i class="cal-wpicker-dot occupied"></i> Ocupado / bloqueado</span><span><i class="cal-wpicker-dot selected"></i> Selecionado</span></div><div class="cal-wpicker-scroll"><div class="cal-wpicker-inner"><div class="cal-wpicker-header"><span>Horário</span>${dates.map(d=>`<strong>${shortDays[parse(d).getDay()]}<br>${dateBR(d)}</strong>`).join('')}</div><div class="cal-wpicker-body"><div class="cal-wpicker-time" style="height:${height}px">${Array.from({length:(rangeEnd-rangeStart)/60},(_,i)=>`<span>${String(7+i).padStart(2,'0')}:00</span>`).join('')}</div>${columns}</div></div></div><input type="hidden" name="date" value="${safeAttr(state.rescheduleChoice?.date||'')}"><input type="hidden" name="time" value="${safeAttr(state.rescheduleChoice?.time||'')}"><div class="cal-reschedule-selection">${state.rescheduleChoice?`Nova aula: <strong>${dateBR(state.rescheduleChoice.date)} às ${safe(state.rescheduleChoice.time)}${state.rescheduleChoice.duration?` (${state.rescheduleChoice.duration} min)`:''}</strong>`:'Selecione um horário livre no calendário.'}</div><label class="field"><span>Observação (opcional)</span><input name="note" maxlength="300" value="${safeAttr(state.rescheduleNote)}" placeholder="Combinado com o aluno"></label><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button type="button" class="btn light" data-action="calSkipLesson" data-id="${safeAttr(l.id)}">Pular data</button><button class="btn" type="submit" ${state.rescheduleChoice?'':'disabled'}>Confirmar reagendamento</button></div></form></div>`);
 }

 async function skipLesson(id){
  const l=lessonById(id);if(!l)throw new Error('Aula não encontrada.');
  const noteInput=typeof document!=='undefined'&&document.querySelector?document.querySelector('.cal-reschedule-modal [name="note"]'):null;
  const note=noteInput?.value?.trim()||'';
  const preview=await call('calendar_skip_lesson',{p_lesson:id,p_note:note||null,p_dry_run:true});
  const newDateStr=preview?.new_date?`${weekNames[parse(preview.new_date).getDay()]}, ${dateBR(preview.new_date)}`:'o final do cronograma';
  const newTimeStr=preview?.new_time?` às ${niceTime(preview.new_time)}`:'';
  const oldDateStr=(l.date||l.original_date)?`${dateBR(l.date||l.original_date)}${(l.time||l.original_time)?' às '+niceTime(l.time||l.original_time):''}`:'data bloqueada';
  const msg=`Pular a aula de ${l.student_name} (${oldDateStr}) e adicionar uma nova aula no final do pacote em ${newDateStr}${newTimeStr}?\n\nO dia da semana e o horário habituais do aluno serão respeitados.`;
  if(!await window.campanellaConfirm(msg,'Pular data e adicionar no final','Confirmar e pular data'))return;
  const res=await call('calendar_skip_lesson',{p_lesson:id,p_note:note||null,p_dry_run:false});
  closeModal();
  toast(`Data pulada. Nova aula adicionada no final em ${dateBR(res?.new_date||preview?.new_date)} às ${niceTime(res?.new_time||preview?.new_time)}.`);
  return reload();
 }
 function interviewDetail(id){
  const iv=(data().interviews||[]).find(x=>x.id===id);if(!iv)throw new Error('Entrevista não encontrada no calendário.');
  const wa=whatsappLink(iv.phone);
  showModal(`<div class="eyebrow">Entrevista Comercial · Lead</div><h2>${safe(iv.student_name||'Lead')}</h2><div class="detail-grid"><div class="detail-item"><span>Data</span><strong>${safe(weekNames[parse(iv.date).getDay()])}, ${dateBR(iv.date)}</strong></div><div class="detail-item"><span>Horário</span><strong>${safe(niceTime(iv.time))} (${Number(iv.duration||30)} min)</strong></div><div class="detail-item"><span>Professor designado</span><strong>${safe(teacherName(iv.teacher_id))}</strong></div><div class="detail-item"><span>Serviço de interesse</span><strong>${safe(iv.service||'—')}</strong></div><div class="detail-item"><span>Telefone</span><strong>${safe(iv.phone||'—')}</strong></div><div class="detail-item"><span>Status</span><strong>${iv.state==='completed'?'Entrevista realizada':'Entrevista agendada'}</strong></div></div>${iv.note?`<p class="form-note" style="margin-top:12px"><strong>Observação:</strong> ${safe(iv.note)}</p>`:''}<div class="form-footer"><button class="btn ghost" type="button" data-action="close">Fechar</button>${wa?`<a class="btn light" href="${safeAttr(wa)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`:''}${!teacherMode()&&typeof openLead==='function'?control('calOpenInterviewLead','Abrir lead / Ficha inicial',`data-id="${safeAttr(iv.lead_id)}"`,'light'):''}${iv.state==='scheduled'?control('calCompleteInterview','Marcar entrevista como realizada',`data-id="${safeAttr(iv.id)}"`,''):''}</div>`);
 }
 function lessonDetail(id){
  const l=data().lessons.find(x=>x.id===id)||lessonById(id);if(!l)throw new Error('Aula não encontrada');
  const isCancelled=l.status==='cancelled';
  const lDate=l.date||l.scheduled_date;
  const canReport=!!lDate&&lDate<=today()&&!isCancelled;
  const canCancelOrDelete=canCancelOrDeleteLesson(l);
  const canRescheduleOrSkip=['scheduled','needs_reschedule','reserved'].includes(l.status);
  const stId=l.student_id||state.studentId||null;
  showModal(`<div class="eyebrow">Aula ${l.lesson_number} de ${safe(l.total||'?')}</div><h2>${safe(l.student_name)}</h2><div class="detail-grid"><div class="detail-item"><span>Data</span><strong>${escapeDate(l.date)}</strong></div><div class="detail-item"><span>Horário</span><strong>${safe(niceTime(l.time)||'A definir')}</strong></div><div class="detail-item"><span>Professor</span><strong>${safe(teacherName(l.teacher_id))}</strong></div><div class="detail-item"><span>Status</span><strong>${safe(textStatus(l.status))}</strong></div></div>${stId?`<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">${control('calV9OpenStudentCalendar','📅 Abrir calendário do aluno',`data-id="${safeAttr(stId)}"`,'light')}${control('calOpenStudentProfile','👤 Abrir perfil',`data-id="${safeAttr(stId)}"`,'light')}</div>`:''}<div class="form-footer" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end"><button class="btn ghost" type="button" data-action="close">Fechar</button>${canReport?control('calOpenClassReport',(l.has_report?'📖 Ver Class Report':'📖 Registrar Class Report'),`data-id="${l.id}"`,'primary'):''}${canCancelOrDelete?control('calCancelLesson','Cancelar aula',`data-id="${l.id}"`,'ghost'):''}${canCancelOrDelete?control('calDeleteLesson','Excluir aula',`data-id="${l.id}"`,'danger'):''}${canRescheduleOrSkip?control('calSkipLesson','Pular data',`data-id="${l.id}"`,'ghost'):''}${canRescheduleOrSkip?control('calReschedule','Reagendar',`data-id="${l.id}"`):''}</div>`);
 }
 function pauseDetail(id){
  const p=(data().pauses||[]).find(x=>x.id===id);
  if(!p)throw new Error('Pausa não encontrada.');
  const from=p.from||p.start_date;
  const to=p.to||p.end_date;
  const count=p.affected_count||0;
  const lessons=Array.isArray(p.affected_lessons)?p.affected_lessons:[];
  const lessonsMarkup=lessons.length?`
   <div style="margin-top:16px;">
    <h4 style="margin:0 0 8px 0;font-size:13px;color:var(--text-secondary,#475569)">Aulas afetadas pela pausa (${lessons.length}):</h4>
    <div class="table-wrap">
     <table class="data-table">
      <thead><tr><th>Aula</th><th>Data original</th><th>Horário</th><th>Destino</th></tr></thead>
      <tbody>
       ${lessons.map(l=>`<tr><td><b>Aula #${safe(l.lesson_number)}</b></td><td>${escapeDate(l.date)}</td><td>${safe(l.time||'—')}</td><td>${l.outcome==='cancel'?'Cancelada (recorrência)':l.outcome==='reschedule'?'A reagendar':(l.new_date?`Empurrada p/ ${escapeDate(l.new_date)}${l.new_time?' '+safe(l.new_time):''}`:'Empurrada p/ o fim')}</td></tr>`).join('')}
      </tbody>
     </table>
    </div>
   </div>`:
   `<div style="margin-top:16px;padding:12px;background:var(--bg-card,#f8fafc);border-radius:6px;color:var(--muted,#64748b);font-size:13px;">Nenhuma aula precisou ser movida por esta pausa.</div>`;

  showModal(`
   <div class="eyebrow">Calendário de aulas · Pausa do aluno</div>
   <h2>${safe(p.student_name)}</h2>
   <div class="detail-grid">
    <div class="detail-item"><span>Período</span><strong>${escapeDate(from)} a ${escapeDate(to)}</strong></div>
    <div class="detail-item"><span>Motivo</span><strong>${safe(p.reason)}</strong></div>
    <div class="detail-item"><span>Professor</span><strong>${safe(p.teacher_name||teacherName(p.teacher_id))}</strong></div>
    <div class="detail-item"><span>Aulas afetadas</span><strong>${count>0?count+' aula(s)':(lessons.length?lessons.length+' aula(s)':'Nenhuma')}</strong></div>
   </div>
   ${lessonsMarkup}
   <div class="form-footer" style="margin-top:20px;display:flex;justify-content:space-between">
    <button type="button" class="btn ghost" data-action="close">Fechar</button>
    ${control('calCancelStudentPause','Cancelar esta pausa',`data-id="${p.id}"`,'danger')}
   </div>
  `);
 }
 function newStudentPauseModal(studentId=null,defaultDate=null,opts={}){
  const tId=teacherMode()?ui.teacherId:(opts?.teacherId!==undefined?opts.teacherId:selectedTeacher());
  const allStudents=data().students||[];
  const filtered=allStudents.filter(s=>!tId||s.teacher_id===tId);
  const students=filtered.length?filtered:allStudents;
  const chosenStudent=studentId||opts?.studentId||state.studentId||(students.length===1?(students[0].student_id||students[0].id):null);
  const chosenInList=chosenStudent&&students.some(s=>(s.student_id||s.id)===chosenStudent);
  const studentOptions=chosenStudent&&!chosenInList&&state.studentProfile?.id===chosenStudent
   ? [{student_id:state.studentProfile.id,name:state.studentProfile.name},...students]
   : students;
  const minDate=teacherMode()?today():'2000-01-01';
  const rawStart=defaultDate||today();
  const dateStart=teacherMode()&&rawStart<today()?today():rawStart;
  const dateEnd=opts?.toDate&&opts.toDate>=dateStart?opts.toDate:(dateStart>=(defaultDate||'')?shift(dateStart,7):defaultDate);
  state.pausePreview=null;

  showModal(`
   <div class="eyebrow">Calendário · Nova pausa</div>
   <h2>Pausa do aluno</h2>
   <p class="modal-intro">Cadastre o período em que o aluno estará ausente (férias, viagem, atestado médico). Antes de confirmar, você verá a prévia exata das aulas futuras afetadas.</p>
   <form id="calStudentPauseForm" data-previewed="0">
    <div class="form-grid">
     <label class="field wide">
      <span>Aluno</span>
      ${chosenStudent&&studentId ? `
       <select disabled>
        ${studentOptions.map(s=>{const sid=s.student_id||s.id;return `<option value="${sid}" ${sid===chosenStudent?'selected':''}>${safe(s.name||s.full_name)}</option>`;}).join('')}
       </select>
       <input type="hidden" name="student_id" value="${safeAttr(chosenStudent)}">
      ` : `
       <select name="student_id" required>
        <option value="">Selecione o aluno...</option>
        ${studentOptions.map(s=>{const sid=s.student_id||s.id;return `<option value="${sid}" ${sid===chosenStudent?'selected':''}>${safe(s.name||s.full_name)}</option>`;}).join('')}
       </select>
      `}
     </label>
     <label class="field">
      <span>Data de início</span>
      <input name="from" type="date" min="${safeAttr(minDate)}" value="${safeAttr(dateStart)}" required>
     </label>
     <label class="field">
      <span>Data de término</span>
      <input name="to" type="date" min="${safeAttr(minDate)}" value="${safeAttr(dateEnd)}" required>
     </label>
     <label class="field wide">
      <span>O que fazer com as aulas futuras do pacote?</span>
      <select name="pause_mode">
       <option value="push" selected>Realocar para o final dentro da vigência do contrato (o que não couber fica a reagendar)</option>
       <option value="reschedule">Deixar aulas pendentes para reagendar individualmente</option>
      </select>
      <small class="muted" style="margin-top:4px;display:block;">A data de término do contrato nunca é alterada. Em recorrência mensal, as aulas futuras do período são canceladas.</small>
     </label>
     <label class="field wide">
      <span>Motivo / Justificativa</span>
      <input name="reason" type="text" maxlength="140" placeholder="Ex.: Viagem em família, cirurgia, recesso" required>
     </label>
    </div>
    <div id="calPausePreviewBox" style="margin-top:12px;"></div>
    <div style="margin-top:12px;padding:12px;background:var(--bg-card,#f8fafc);border-radius:6px;font-size:12px;color:var(--muted,#64748b);">
     <strong>Regras da pausa:</strong>
     <ul style="margin:6px 0 0 18px;padding:0;">
      <li>Apenas aulas futuras (hoje ou após, fuso de São Paulo) entram no impacto. Aulas passadas e já registradas permanecem intactas.</li>
      <li>A data de término do contrato nunca é estendida: aulas que não couberem na vigência atual ficam pendentes para reagendar, preservando o saldo.</li>
      <li>Cancelar a pausa posteriormente não desfaz as aulas já realocadas.</li>
     </ul>
    </div>
    <div class="form-footer" style="margin-top:16px;">
     <button type="button" class="btn ghost" data-action="close">Cancelar</button>
     <button type="submit" class="btn" id="calPauseSubmitBtn">Ver prévia do impacto</button>
    </div>
   </form>
  `);
 }
 function openFitRescheduleModal(date,opts={}){
  const d=date||state.selected||today();
  const teacher=opts?.teacherId!==undefined?opts.teacherId:selectedTeacher();
  const activeStudent=opts?.studentId!==undefined?opts.studentId:state.studentId;
  const pending=(data().lessons||[]).filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher)&&(!activeStudent||l.student_id===activeStudent||l.student2_id===activeStudent));
  if(!pending.length){toast('Nenhuma aula pendente de reagendamento neste contexto.');return;}
  showModal(`
   <div class="eyebrow">Encaixar aula a reagendar</div>
   <h2>Escolha a aula para encaixar em ${dateBR(d)}</h2>
   <p class="modal-intro">Selecione uma aula pendente de reagendamento. O modal de reagendamento abrirá diretamente na semana de ${dateBR(d)}.</p>
   <div class="cc-day-menu-items">
    ${pending.map(l=>`
     <div class="cc-day-menu-item">
      <div class="cc-day-menu-item-info">
       <strong>${safe(l.student_name)} · Aula #${l.lesson_number}</strong>
       <small>${safe(teacherName(l.teacher_id))} · ${Number(l.duration||60)} min · era ${l.original_date?dateBR(l.original_date):'Data pendente'}${l.original_time?' às '+safe(niceTime(l.original_time)):''}</small>
      </div>
      <div class="cc-day-menu-item-actions">
       <button type="button" class="btn mini primary" data-action="calFitRescheduleLesson" data-id="${safeAttr(l.id)}" data-date="${safeAttr(d)}">Encaixar</button>
      </div>
     </div>
    `).join('')}
   </div>
   <div class="form-footer" style="margin-top:16px;"><button type="button" class="btn ghost" data-action="close">Fechar</button></div>
  `);
 }
 function openPendingReschedulesModal(opts={}){
  const teacher=opts?.teacherId!==undefined?opts.teacherId:selectedTeacher();
  const activeStudent=opts?.studentId!==undefined?opts.studentId:null;
  const pending=(data().lessons||[]).filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher)&&(!activeStudent||l.student_id===activeStudent||l.student2_id===activeStudent));
  showModal(`
   <div class="eyebrow">Reagendamentos pendentes</div>
   <h2>Aulas a reagendar (${pending.length})</h2>
   ${pending.length?`
    <div class="cc-day-menu-items" style="margin-top:12px;">
     ${pending.map(l=>`
      <div class="cc-day-menu-item">
       <div class="cc-day-menu-item-info">
        <strong>${safe(l.student_name)} · Aula #${l.lesson_number}</strong>
        <small>${safe(teacherName(l.teacher_id))} · ${Number(l.duration||60)} min · era ${l.original_date?dateBR(l.original_date):'Data pendente'}${l.original_time?' às '+safe(niceTime(l.original_time)):''}</small>
       </div>
       <div class="cc-day-menu-item-actions">
        ${control('calReschedule','Reagendar',`data-id="${safeAttr(l.id)}"`,'primary')}
        ${control('calSkipLesson','Pular data',`data-id="${safeAttr(l.id)}"`,'ghost')}
       </div>
      </div>
     `).join('')}
    </div>
   `:'<p class="muted" style="margin-top:12px;">Nenhuma aula pendente de reagendamento neste filtro.</p>'}
   <div class="form-footer" style="margin-top:16px;"><button type="button" class="btn ghost" data-action="close">Fechar</button></div>
  `);
 }
 function openDayMenu(date,opts={}){
  const d=date||state.selected||today();
  const dt=parse(d);
  // D86: respeita explicitamente o filtro do chamador (ex.: V9) sem vazar filtro da aba Horários
  const teacher=opts?.teacherId!==undefined?opts.teacherId:selectedTeacher();
  const activeStudent=opts?.studentId!==undefined?opts.studentId:(state.studentId||(v9&&v9.getState?v9.getState().studentId:null));
  const rawLessons=sessionsFor(d,teacher);
  const lessons=activeStudent?rawLessons.filter(l=>l.student_id===activeStudent||l.student2_id===activeStudent):rawLessons;
  const blocks=blocksFor(d,teacher);
  const pauses=activeStudent?pausesFor(d,teacher,activeStudent):[];
  const dayName=weekNames[dt.getDay()];
  const dateFormatted=dateBR(d);
  const isPastDay=d<today();
  const canPauseContext=!!activeStudent||lessons.length>0;
  const pendingForContext=(data().lessons||[]).filter(l=>l.status==='needs_reschedule'&&(!teacher||l.teacher_id===teacher)&&(!activeStudent||l.student_id===activeStudent||l.student2_id===activeStudent));
  const summaryParts=[`${lessons.length} aula${lessons.length===1?'':'s'}`,`${blocks.length} bloqueio${blocks.length===1?'':'s'}`];
  if(pauses.length)summaryParts.push(`${pauses.length} pausa${pauses.length===1?'':'s'}`);

  showModal(`
   <div class="eyebrow">Ações do calendário · ${safe(summaryParts.join(' · '))}</div>
   <h2>${safe(dayName)}, ${dateFormatted}</h2>
   
   <div class="cc-day-menu-actions">
    <button type="button" class="btn light" data-action="calDayMenuViewDay" data-date="${d}">
     📅 Ver o dia
    </button>
    ${activeStudent ? '' : (isPastDay && teacherMode() ? `
     <button type="button" class="btn light" disabled title="Bloqueio em data passada não disponível para professor. Use a aba Bloqueios com um administrador se necessário.">
      ${navIcon('lock')} Bloquear (indisponível no passado)
     </button>
    ` : `
     <button type="button" class="btn light" data-action="calDayMenuNewBlock" data-date="${d}">
      ${navIcon('lock')} ${isPastDay ? '+ Bloqueio histórico' : '+ Novo bloqueio'}
     </button>
    `)}
    ${canPauseContext ? `
     <button type="button" class="btn light" data-action="calDayMenuNewPause" data-date="${d}" ${activeStudent?`data-student="${safeAttr(activeStudent)}"`:''}>
      ⏸ + Pausa do aluno
     </button>
    ` : ''}
    ${!isPastDay ? `
     <button type="button" class="btn light" data-action="calDayMenuNewOneOff" data-date="${d}">
      ${navIcon('plus')} + Horário avulso
     </button>
    ` : ''}
    ${!isPastDay && pendingForContext.length > 0 ? `
     <button type="button" class="btn light" data-action="calDayMenuFitReschedule" data-date="${d}" ${activeStudent?`data-student="${safeAttr(activeStudent)}"`:''}>
      ↺ Encaixar aula a reagendar (${pendingForContext.length})
     </button>
    ` : ''}
   </div>

   <div class="cc-day-menu-section" style="margin-top:20px;">
    <h3 style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-color);">Aulas agendadas (${lessons.length})</h3>
    ${lessons.length ? `
     <div class="cc-day-menu-items">
      ${lessons.map(l=>{
       const isCancelled=l.status==='cancelled';
       const canAct=canCancelOrDeleteLesson(l);
       const canResched=['scheduled','needs_reschedule','reserved'].includes(l.status);
       return `
        <div class="cc-day-menu-item">
         <div class="cc-day-menu-item-info">
          <strong>${safe(niceTime(l.time))} · ${safe(l.student_name)}</strong>
          <small>Aula #${l.lesson_number} · ${Number(l.duration||60)} min · <span class="pill pill-${l.status==='completed'?'signed':l.status==='needs_reschedule'?'warning':'neutral'}">${safe(textStatus(l.status))}</span></small>
         </div>
         <div class="cc-day-menu-item-actions">
          <button type="button" class="btn mini light" data-action="calLesson" data-id="${l.id}">Detalhes</button>
          ${d <= today() && !isCancelled ? `<button type="button" class="btn mini primary" data-action="calOpenClassReport" data-id="${l.id}">${l.has_report ? 'Ver Class Report' : 'Registrar Class Report'}</button>` : ''}
          ${canResched ? `<button type="button" class="btn mini light" data-action="calReschedule" data-id="${l.id}">Reagendar</button>` : ''}
          ${canAct ? `<button type="button" class="btn mini ghost danger-text" data-action="calCancelLesson" data-id="${l.id}" title="Cancelar aula">✕</button>` : ''}
          ${canAct ? `<button type="button" class="btn mini ghost danger-text" data-action="calDeleteLesson" data-id="${l.id}" title="Excluir aula">🗑</button>` : ''}
         </div>
        </div>
       `;
      }).join('')}
     </div>
    ` : `<p class="muted" style="font-size:13px;margin:4px 0 12px 0;">Nenhuma aula agendada para este dia.</p>`}
   </div>

   ${blocks.length ? `
    <div class="cc-day-menu-section" style="margin-top:16px;">
     <h3 style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-color);">Bloqueios ativos (${blocks.length})</h3>
     <div class="cc-day-menu-items">
      ${blocks.map(b=>`
       <div class="cc-day-menu-item">
        <div class="cc-day-menu-item-info">
         <strong>🔒 ${safe(b.reason)}</strong>
         <small>${b.start_time ? niceTime(b.start_time)+'–'+niceTime(b.end_time) : 'Dia inteiro'} · De ${dateBR(b.from||b.start_date)} a ${dateBR(b.to||b.end_date)}</small>
        </div>
        <div class="cc-day-menu-item-actions">
         <button type="button" class="btn mini light" data-action="calBlockDetail" data-id="${b.id}">Ver</button>
         <button type="button" class="btn mini danger" data-action="calCancelBlock" data-id="${b.id}">Excluir bloqueio</button>
        </div>
       </div>
      `).join('')}
     </div>
    </div>
   ` : ''}

   ${pauses.length ? `
    <div class="cc-day-menu-section" style="margin-top:16px;">
     <h3 style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-color);">Pausas do aluno (${pauses.length})</h3>
     <div class="cc-day-menu-items">
      ${pauses.map(p=>`
       <div class="cc-day-menu-item">
        <div class="cc-day-menu-item-info">
         <strong>⏸ ${safe(p.student_name)}</strong>
         <small>${safe(p.reason)} · De ${dateBR(p.from||p.start_date)} a ${dateBR(p.to||p.end_date)} (${p.affected_count||0} aula(s) afetada(s))</small>
        </div>
        <div class="cc-day-menu-item-actions">
         <button type="button" class="btn mini light" data-action="calPauseDetail" data-id="${p.id}">Ver</button>
         <button type="button" class="btn mini danger" data-action="calCancelStudentPause" data-id="${p.id}">Excluir pausa</button>
        </div>
       </div>
      `).join('')}
     </div>
    </div>
   ` : ''}

   <div class="form-footer" style="margin-top:20px;">
    <button type="button" class="btn ghost" data-action="close">Fechar</button>
   </div>
  `);
 }
 function openStudentScheduleModal(date, studentId){
  const targetDate=date||today();
  const stId=studentId||state.studentId||state.studentProfile?.id||null;
  const profile=(state.studentProfile&&state.studentProfile.id===stId)?state.studentProfile:null;
  const stName=profile?.name||db.students?.find(s=>s.id===stId)?.full_name||'Aluno';
  const allLessons=profile
   ? (profile.contracts||[]).flatMap(c=>(c.lessons||[]).map(l=>({...l,lesson_number:l.number,contract:c,contract_id:c.id,student_id:stId,student_name:stName,teacher_id:l.teacher_id||c.teacher_id})))
   : (data().lessons||[]).filter(l=>l.student_id===stId||l.student2_id===stId);
  const pending=allLessons.filter(l=>l.status==='needs_reschedule').sort((a,b)=>(a.number||a.lesson_number||0)-(b.number||b.lesson_number||0));
  const movable=allLessons.filter(l=>['scheduled','reserved'].includes(l.status)&&l.date>=today()&&l.date!==targetDate).sort((a,b)=>(a.date||'').localeCompare(b.date||'')).slice(0,8);
  const teacherId=profile?.teacher_id||profile?.contracts?.find(c=>c.status==='signed')?.teacher_id||selectedTeacher();
  const dObj=parse(targetDate);
  const dayLabel=`${weekNames[dObj.getDay()]}, ${dateBR(targetDate)}`;
  showModal(`
   <div class="eyebrow">Agendar aula · ${safe(stName)}</div>
   <h2>${safe(dayLabel)}</h2>
   <p class="modal-intro">Encaixe uma aula pendente de reagendamento, mova uma aula futura para esta data ou abra um horário avulso do professor.</p>
   ${pending.length?`
    <div class="cc-day-menu-section" style="margin-bottom:16px;">
     <h3 style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-color);">Aulas pendentes de reagendamento (${pending.length})</h3>
     <div class="cc-day-menu-items">
      ${pending.map(l=>`
       <div class="cc-day-menu-item">
        <div class="cc-day-menu-item-info">
         <strong>Aula #${Number(l.lesson_number||l.number||0)}</strong>
         <small>Data original: ${l.date?dateBR(l.date):'Sem data'} · ${safe(l.contract?.course||'Aulas')} · ${Number(l.duration||60)} min</small>
        </div>
        <div class="cc-day-menu-item-actions">
         <button type="button" class="btn mini" data-action="calFitRescheduleLesson" data-id="${safeAttr(l.id)}" data-date="${safeAttr(targetDate)}">Encaixar nesta data</button>
        </div>
       </div>
      `).join('')}
     </div>
    </div>
   `:'<div class="inline-note" style="margin-bottom:14px;">Este aluno não possui aulas pendentes na fila de reagendamento.</div>'}
   ${movable.length?`
    <div class="cc-day-menu-section" style="margin-bottom:16px;">
     <h3 style="font-size:14px;font-weight:700;margin-bottom:8px;color:var(--text-color);">Ou mover uma próxima aula para ${dateBR(targetDate)}</h3>
     <div class="cc-day-menu-items">
      ${movable.map(l=>`
       <div class="cc-day-menu-item">
        <div class="cc-day-menu-item-info">
         <strong>Aula #${Number(l.lesson_number||l.number||0)} · ${dateBR(l.date)} ${l.time?niceTime(l.time):''}</strong>
         <small>${safe(l.contract?.course||'Aulas')} · ${Number(l.duration||60)} min</small>
        </div>
        <div class="cc-day-menu-item-actions">
         <button type="button" class="btn mini light" data-action="calFitRescheduleLesson" data-id="${safeAttr(l.id)}" data-date="${safeAttr(targetDate)}">Reagendar para cá</button>
        </div>
       </div>
      `).join('')}
     </div>
    </div>
   `:''}
   <div class="cc-day-menu-actions" style="margin-top:12px;">
    <button type="button" class="btn light" data-action="calDayMenuNewOneOff" data-date="${safeAttr(targetDate)}" data-teacher="${safeAttr(teacherId||'')}">＋ Abrir horário avulso neste dia</button>
   </div>
   <div class="form-footer" style="margin-top:16px;">
    <button type="button" class="btn ghost" data-action="close">Fechar</button>
   </div>
  `);
 }
 function lessonById(id){return data().lessons.find(l=>l.id===id)||state.studentProfile?.contracts?.flatMap(c=>(c.lessons||[]).map(l=>({...l,lesson_number:l.number,student_name:c.kind==='dupla'?(c.student_name||state.studentProfile.name):state.studentProfile.name,contract_id:c.id,total:c.total}))).find(l=>l.id===id);}
 function scheduleForContract(contract){
  const linkedStudent=db.students?.find(st=>st.id===contract?.student_id);
  const ids=contract?.status==='signed'&&linkedStudent?.calendar_slot_ids?.length?linkedStudent.calendar_slot_ids:(contract?.terms?.calendar_v6?.slot_ids||[]);
  const slots=ids.map(id=>data().slots.find(s=>s.id===id&&s.active&&s.slot_date===null)).filter(Boolean)
   .sort((a,b)=>a.weekday-b.weekday||niceTime(a.time).localeCompare(niceTime(b.time)));
  return slots.map(x=>({day:x.weekday,time:niceTime(x.time),duration:x.duration}));
 }
 function getProfileTab(){
  const raw=state.profileMainTab||'sobre';
  if(raw==='contratos'&&teacherMode())return 'sobre';
  return ['sobre','contratos','calendario','reports'].includes(raw)?raw:'sobre';
 }
 function setProfileTab(tab){
  const valid=['sobre','contratos','calendario','reports'].includes(tab)?tab:'sobre';
  state.profileMainTab=(valid==='contratos'&&teacherMode())?'sobre':valid;
 }
 async function openStudent(id,show=true,opts={}){
  if(!id)throw new Error('Aluno não identificado.');
  if(!state.snapshot||state.snapshotSchool!==school())await load();
  const changedStudent=state.studentId!==id;
  if(changedStudent){
   state.studentLessonsTab='future';
   if(opts?.tab)setProfileTab(opts.tab);
   else if(show)setProfileTab('sobre');
   if(v9&&v9.clearSelection)v9.clearSelection();
  }else if(opts?.tab){
   setProfileTab(opts.tab);
  }
  const [profile, reports] = await Promise.all([
   call('calendar_student_profile',{p_school:school(),p_student:id}),
   call('student_reports_list',{p_school:school(),p_student:id}).catch(()=>[])
  ]);
  state.studentId=id;
  state.studentProfile=profile;
  state.studentReports=Array.isArray(reports)?reports:[];
  // D82: pré-carregar resumos anuais de todos os anos cobertos pelos contratos e aulas do aluno
  if(v9&&v9.ensureStudentYearsLoaded){
   await v9.ensureStudentYearsLoaded(profile).catch(()=>{});
  }
  if(show){if(teacherMode()){state.page='student-profile';renderCalendar();}else{ui.studentReturnPage=ui.page;ui.studentId=id;ui.page='student-profile';render();}}
  return profile;
 }
 const lessonSort=(a,b)=>(a.date||a.original_date||'9999-12-31').localeCompare(b.date||b.original_date||'9999-12-31')||String(a.time||'').localeCompare(String(b.time||''));
 function studentProfileView(admin=false,adminSections=null){
  const profile=state.studentProfile;
  if(!profile)return '<section class="panel cal-section"><p>Selecione um aluno para abrir o histórico.</p></section>';
  const contracts=profile.contracts||[];
  const all=contracts.flatMap(c=>(c.lessons||[]).map(l=>({...l,contract:c}))).sort(lessonSort);
  const completed=all.filter(l=>l.status==='completed');
  const absence=all.filter(l=>l.status==='absent_consumed');
  const open=all.filter(l=>['scheduled','reserved'].includes(l.status));
  const pending=all.filter(l=>l.status==='needs_reschedule');
  const future=open.filter(l=>l.date>=today()).sort(lessonSort);
  const past=[...completed,...absence,...open.filter(l=>l.date&&l.date<today())].sort(lessonSort).reverse();
  const planned=open.filter(l=>!l.date||l.date<today()).length;
  const phone=formatPhone(profile.phone),wa=whatsappLink(profile.phone);
  const topTeacher=profile.teacher_id||contracts.find(c=>c.status==='signed')?.teacher_id||contracts[0]?.teacher_id;
  const slotTags=[...new Map((profile.current_slots?.length?profile.current_slots:contracts.flatMap(c=>c.slots||[])).map(s=>[s.id,s])).values()]
    .sort((a,b)=>a.weekday-b.weekday||niceTime(a.time).localeCompare(niceTime(b.time)))
    .map(s=>`<span class="cal-student-slot">${safe(shortDays[s.weekday])} · ${safe(niceTime(s.time))} (${Number(s.duration)} min)</span>`).join('');
  const habitualSlotIds=new Set(profile.slot_ids||[]);
  const tempFutureLessons=future.filter(l=>!l.manual_override&&((l.slot_id&&habitualSlotIds.size&&!habitualSlotIds.has(l.slot_id))||(l.history||[]).some(h=>h.event==='student_schedule_temp_changed'&&h.new_date===l.date)));
  const tempBanner=(()=>{
   if(!tempFutureLessons.length)return '';
   const firstTemp=tempFutureLessons[0],lastTemp=tempFutureLessons[tempFutureLessons.length-1];
   const afterReturn=future.find(l=>!l.manual_override&&l.date>lastTemp.date&&(!l.slot_id||habitualSlotIds.has(l.slot_id)));
   const slotDesc=[...new Set(tempFutureLessons.map(l=>`${shortDays[parse(l.date).getDay()]} · ${niceTime(l.time)}`))].join(', ');
   const periodDesc=firstTemp.date===lastTemp.date?`em <strong>${dateBR(firstTemp.date)}</strong>`:`de <strong>${dateBR(firstTemp.date)}</strong> até <strong>${dateBR(lastTemp.date)}</strong>`;
   const returnDesc=afterReturn?` · volta ao horário habitual em <strong>${dateBR(afterReturn.date)}</strong>`:'';
   return `<div class="cal-temp-schedule-banner"><strong>Alteração programada:</strong> ${safe(slotDesc)} (${tempFutureLessons.length} aula${tempFutureLessons.length===1?'':'s'} ${periodDesc}${returnDesc})</div>`;
  })();
  const allLessonRows=rows=>rows.length?rows.map(l=>{
   const detail=(l.history||[]).length?`<details class="cal-lesson-history"><summary>Histórico de alterações (${l.history.length})</summary>${l.history.map(h=>`<div>${h.at?new Date(h.at).toLocaleDateString('pt-BR'):''} · ${safe(h.event)}${h.old_date?` · ${dateBR(h.old_date)}${h.old_time?' '+safe(niceTime(h.old_time)):''}`:''}${h.new_date?` → ${dateBR(h.new_date)}${h.new_time?' '+safe(niceTime(h.new_time)):''}`:''}${h.note?` · ${safe(h.note)}`:''}</div>`).join('')}</details>`:'';
   const isTemp=!l.manual_override&&((l.slot_id&&habitualSlotIds.size&&!habitualSlotIds.has(l.slot_id))||(l.history||[]).some(h=>h.event==='student_schedule_temp_changed'&&h.new_date===l.date));
   const originBadge=l.origin==='after_end'?' <span class="pill pill-warning" style="margin-left:4px">Após término</span>':(l.origin==='makeup'?` <span class="pill pill-signed" style="margin-left:4px">Reposição${l.makeup_deadline?` (até ${dateBR(l.makeup_deadline)})`:''}</span>`:(l.origin==='overflow'?' <span class="pill pill-warning" style="margin-left:4px">Excedente</span>':''));
   return `<div class="cal-lesson-row"><span class="cal-lesson-number">#${Number(l.number)}</span><div class="cal-lesson-main"><strong>${l.date?`${safe(weekNames[parse(l.date).getDay()])}, ${dateBR(l.date)}`:'Data a definir'} ${l.time?'· '+safe(niceTime(l.time)):''}${isTemp?' <span class="cal-temp-badge">Horário temporário</span>':''}${originBadge}</strong><small>${safe(l.teacher_name||teacherName(l.teacher_id))} · ${safe(l.contract.course||'Aulas')} · ${Number(l.duration)} min · ${safe(textStatus(l.status))}</small>${detail}</div><div class="cal-lesson-actions">${l.date&&l.date<=today()&&l.status!=='cancelled'?control('calOpenClassReport',l.has_report?'Ver Class Report':'Registrar Class Report',`data-id="${safeAttr(l.id)}"`,'primary'):''}${['scheduled','needs_reschedule','reserved'].includes(l.status)?control('calReschedule','Reagendar',`data-id="${safeAttr(l.id)}"`,'light'):''}${['scheduled','needs_reschedule','reserved'].includes(l.status)?control('calSkipLesson','Pular data',`data-id="${safeAttr(l.id)}"`,'ghost'):''}</div></div>`;
  }).join(''):'<p class="muted">Nenhuma aula neste grupo.</p>';
  const total=contracts.reduce((n,c)=>n+Number(c.total||c.terms?.lessons_count||c.lessons_count||0),0);
  const doneBefore=contracts.reduce((n,c)=>n+Number(c.lessons_done_before??c.terms?.ongoing?.lessons_done_before??c.terms?.lessons_done_before??0),0);
  const basic=admin&&adminSections?.registration?adminSections.registration:`<section class="panel cal-section cal-profile-registration"><div class="panel-head"><h2>Dados cadastrais</h2></div><div class="profile-grid"><div class="detail-item"><span>Nome</span><strong>${safe(profile.name)}</strong></div><div class="detail-item"><span>Professor responsável</span><strong>${safe(teacherName(topTeacher))}</strong></div><div class="detail-item"><span>Telefone</span><strong>${safe(profile.phone||'—')}</strong></div><div class="detail-item"><span>E-mail</span><strong>${safe(profile.email||'—')}</strong></div></div></section>`;
  const contractCards=admin&&adminSections?.contracts?adminSections.contracts:contracts.map(c=>`<div class="cal-lesson-row"><div class="cal-lesson-main"><strong>${safe(c.course||'Aulas')} · ${safe(c.package||'Pacote')}${c.kind==='dupla'?`<span class="pill pill-signed" style="margin-left:6px">Dupla${c.partner_name?` com ${safe(c.partner_name)}`:''}</span>`:''}</strong><small>${safe(c.teacher_name||teacherName(c.teacher_id))} · ${c.start?dateBR(c.start):'—'} a ${c.contract_end?dateBR(c.contract_end):'—'} · ${safe(c.status)}</small></div></div>`).join('')||'<p class="muted">Sem matrículas vinculadas.</p>';
  const profileMetricsHtml=`<div class="cal-profile-metrics"><div><strong>${total}</strong><span>Aulas contratadas</span></div>${doneBefore>0?`<div><strong>${doneBefore}</strong><span>Antes da implantação</span></div>`:''}<div><strong>${completed.length}</strong><span>${doneBefore>0?'Realizadas no sistema':'Realizadas'}</span></div><div><strong>${future.length}</strong><span>Futuras</span></div><button type="button" class="cal-profile-metric-btn ${pending.length?'is-warn':''}" data-action="calProfileOpenPending" title="Ver aulas a reagendar"><strong>${pending.length}</strong><span>A reagendar</span></button></div>`;

  // D92: Abas principais do perfil do aluno
  const activeTab=admin?(state.profileMainTab||'sobre'):(state.profileMainTab==='contratos'?'sobre':(state.profileMainTab||'sobre'));
  const contractCount=adminSections?.contractCount??contracts.length;
  const reportsList=state.studentReports||[];
  const reportsFilledCount=reportsList.filter(r=>r.has_report).length;
  const hwCount=reportsList.filter(r=>r.homework&&String(r.homework).trim()).length;

  const tabsNav=`<nav class="cal-profile-tabs" role="tablist" aria-label="Seções do perfil do aluno">
   <button type="button" role="tab" aria-selected="${activeTab==='sobre'}" class="cal-profile-tab ${activeTab==='sobre'?'is-active':''}" data-action="calProfileMainTab" data-tab="sobre">${navIcon('profile')} <span>Sobre</span></button>
   ${admin?`<button type="button" role="tab" aria-selected="${activeTab==='contratos'}" class="cal-profile-tab ${activeTab==='contratos'?'is-active':''}" data-action="calProfileMainTab" data-tab="contratos">${navIcon('school')} <span>Contratos e matrículas</span> <span class="cal-tab-badge">${contractCount}</span></button>`:''}
   <button type="button" role="tab" aria-selected="${activeTab==='calendario'}" class="cal-profile-tab ${activeTab==='calendario'?'is-active':''}" data-action="calProfileMainTab" data-tab="calendario">${navIcon('calendar')} <span>Calendário</span> <span class="cal-tab-badge">${future.length}</span></button>
   <button type="button" role="tab" aria-selected="${activeTab==='reports'}" class="cal-profile-tab ${activeTab==='reports'?'is-active':''}" data-action="calProfileMainTab" data-tab="reports">${navIcon('list')} <span>Class Report</span> <span class="cal-tab-badge">${reportsFilledCount}</span></button>
  </nav>`;

  const weeklySlotsSection=`<section class="panel cal-section cal-profile-subsection"><div class="panel-head"><h2>Horários semanais atuais</h2>${contracts.some(c=>c.status==='signed')?control('calEditStudentSlots','Alterar professor e horários',`data-id="${safeAttr(profile.id)}"`,'light'):''}</div><div class="cal-student-slots">${slotTags||'<span class="muted">Não há horário fixo associado nesta matrícula.</span>'}</div>${tempBanner}${planned?`<p class="form-note">${planned} aula(s) anterior(es) sem registro de realização.</p>`:''}</section>`;

  let tabContent='';
  if(activeTab==='sobre'){
   const activeContract=contracts.find(c=>c.status==='signed')||contracts[0];
   const quickSummary=activeContract?`<section class="panel cal-section"><div class="panel-head"><h2>Resumo da matrícula atual</h2><button type="button" class="btn mini light" data-action="calProfileMainTab" data-tab="calendario">Abrir calendário →</button></div><div class="profile-grid"><div class="detail-item"><span>Curso / Pacote</span><strong>${safe(activeContract.course||'Aulas')} · ${safe(activeContract.package||'Pacote')}</strong></div><div class="detail-item"><span>Vigência</span><strong>${activeContract.start?dateBR(activeContract.start):'—'} a ${activeContract.contract_end?dateBR(activeContract.contract_end):'—'}</strong></div><div class="detail-item"><span>Modalidade</span><strong>${activeContract.kind==='dupla'?`Dupla${activeContract.partner_name?` com ${safe(activeContract.partner_name)}`:''}`:'Individual'}</strong></div><div class="detail-item"><span>Professor</span><strong>${safe(activeContract.teacher_name||teacherName(activeContract.teacher_id))}</strong></div></div></section>`:'';
   tabContent=`${basic}${weeklySlotsSection}${quickSummary}`;
  }else if(activeTab==='contratos'&&admin){
   tabContent=`<section class="panel cal-section"><div class="panel-head"><h2>Contratos e matrículas <span class="cal-count">${contractCount}</span></h2></div>${contractCards}</section>`;
  }else if(activeTab==='calendario'){
   const profileCalTab=['year','month','list'].includes(state.profileCalTab)?state.profileCalTab:'year';
   const profileCalDate=state.profileCalDate||today();
   const profileCalHtml=v9&&v9.studentProfileCalendarView?v9.studentProfileCalendarView(profile,profileCalTab,profileCalDate):'';
   const listHtml=`<div class="cal-profile-list-view">
    ${weeklySlotsSection}
    <section class="panel cal-section cal-lessons-tabs-section"><div class="cal-lessons-tabs" role="tablist"><button type="button" class="cal-lessons-tab ${(state.studentLessonsTab||'future')==='future'?'is-active':''}" data-action="calStudentLessonsTab" data-tab="future">Próximas aulas <span class="cal-count">${future.length}</span></button><button type="button" class="cal-lessons-tab ${state.studentLessonsTab==='past'?'is-active':''}" data-action="calStudentLessonsTab" data-tab="past">Datas passadas <span class="cal-count">${past.length}</span></button>${pending.length?`<button type="button" class="cal-lessons-tab ${state.studentLessonsTab==='pending'?'is-active':''}" data-action="calStudentLessonsTab" data-tab="pending">Para reagendar <span class="cal-count">${pending.length}</span></button>`:''}</div><div data-lessons-tab-panel="future" style="display:${(state.studentLessonsTab||'future')==='future'?'block':'none'}"><div class="panel-head"><h2>Próximas aulas <span class="cal-count">${future.length}</span></h2></div>${allLessonRows(future)}</div><div data-lessons-tab-panel="past" style="display:${state.studentLessonsTab==='past'?'block':'none'}"><div class="panel-head"><h2>Datas passadas · Histórico de aulas e presenças <span class="cal-count">${past.length}</span></h2></div>${doneBefore>0?`<p class="form-note" style="margin-bottom:12px">Este aluno possui ${doneBefore} aula(s) realizadas antes do início no sistema. O histórico abaixo exibe apenas as aulas registradas no Campanella.</p>`:''}${allLessonRows(past)}</div>${pending.length?`<div data-lessons-tab-panel="pending" style="display:${state.studentLessonsTab==='pending'?'block':'none'}"><div class="panel-head"><h2>Aulas para reagendar <span class="cal-count">${pending.length}</span></h2></div>${allLessonRows(pending)}</div>`:''}</section>
   </div>`;
   tabContent=`<section class="panel cal-section cc-profile-cal-panel">
    <div class="cc-profile-cal-container">
     <div class="cc-profile-tab-bar">
      <div class="cc-segmented" role="tablist">
       <button type="button" class="cc-seg-btn ${profileCalTab==='year'?'active':''}" data-action="calProfileCalTab" data-tab="year">Ano</button>
       <button type="button" class="cc-seg-btn ${profileCalTab==='month'?'active':''}" data-action="calProfileCalTab" data-tab="month">Mês</button>
       <button type="button" class="cc-seg-btn ${profileCalTab==='list'?'active':''}" data-action="calProfileCalTab" data-tab="list">Lista</button>
      </div>
      <div class="actions" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
       ${profileCalTab==='month'?`
        <button type="button" class="btn mini ghost" data-action="calProfileCalNav" data-dir="prev" title="Mês anterior">‹</button>
        <button type="button" class="btn mini ghost" data-action="calProfileCalNav" data-dir="today" title="Hoje">Hoje</button>
        <button type="button" class="btn mini ghost" data-action="calProfileCalNav" data-dir="next" title="Próximo mês">›</button>
        <strong style="margin-left:4px;font-size:14px;color:var(--cc-text);">${safe(monthLabel(profileCalDate))}</strong>
       `:''}
       ${contracts.some(c=>c.status==='signed')?control('calEditStudentSlots','Alterar horários',`data-id="${safeAttr(profile.id)}"`,'light'):''}
       <button type="button" class="btn mini light" data-action="calNewStudentPause" data-student="${safeAttr(profile.id)}" data-date="${safeAttr(today())}">⏸ Pausar aluno</button>
      </div>
     </div>
     ${profileCalTab==='list'?listHtml:profileCalHtml}
    </div>
   </section>`;
  }else if(activeTab==='reports'){
   const reportSubtab=state.profileReportSubtab||'diary';
   const reportTabHtml=classReport?classReport.renderStudentProfileReportTab(profile.id,school(),reportsList,{
    period:state.reportFilterPeriod||'all',
    onlyHomework:!!state.reportOnlyHomework,
    onlyUnrecorded:!!state.reportOnlyUnrecorded,
    sortDir:state.reportSortDir||'desc'
   }):'';
   const homeworkTabHtml=classReport?classReport.renderStudentProfileHomeworkTab(reportsList):'';
   tabContent=`<section class="panel cal-section">
    <div class="cal-profile-subtabs" role="tablist">
     <button type="button" role="tab" aria-selected="${reportSubtab==='diary'}" class="cc-seg-btn ${reportSubtab==='diary'?'active':''}" data-action="calProfileReportSubtab" data-subtab="diary">Diário de Classe <span class="cal-count">${reportsList.length}</span></button>
     <button type="button" role="tab" aria-selected="${reportSubtab==='homework'}" class="cc-seg-btn ${reportSubtab==='homework'?'active':''}" data-action="calProfileReportSubtab" data-subtab="homework">Lição de casa <span class="cal-count">${hwCount}</span></button>
    </div>
    ${reportSubtab==='homework'?homeworkTabHtml:reportTabHtml}
   </section>`;
  }

  return `<div class="cal-profile-page"><header class="page-head cal-profile-head"><div><button type="button" class="btn mini ghost" data-action="${admin?'studentProfileBack':'calStudentBack'}">${navIcon('arrow')} Voltar</button><p class="eyebrow">Perfil do aluno</p><h1>${safe(profile.name)}</h1></div><div class="cal-profile-contact"><button type="button" class="btn light" data-action="calOpenStudentPortalModal" data-id="${safeAttr(profile.id)}" data-name="${safeAttr(profile.name||'')}">🔗 Link do aluno</button>${wa?`<a class="btn light" href="${safeAttr(wa)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`:''}${phone?`<a class="btn ghost" href="tel:${safeAttr(phone)}">Ligar</a>`:''}${profile.email?`<a class="btn ghost" href="mailto:${safeAttr(profile.email)}">E-mail</a>`:''}</div></header>
  ${profileMetricsHtml}
  ${tabsNav}
  <div class="cal-profile-tab-panel" data-active-tab="${safeAttr(activeTab)}">
   ${tabContent}
  </div>
  </div>`;
 }
 async function studentDetail(id){
  const s=studentForContract(id);
  if(!s?.student_id)throw new Error('Aluno ainda não possui cadastro completo. Finalize a matrícula.');
  return openStudent(s.student_id);
 }

 function studentSlotChoices(teacher,selectedIds=[]){
  const slots=data().slots.filter(sl=>sl.teacher_id===teacher&&sl.active&&sl.slot_date===null);
  const oldId=state.studentProfile?.id;
  const booked=(data().roster||[]).filter(r=>r.teacher_id===teacher&&r.student_id!==oldId).map(r=>r.slot_id);
  const profile=state.studentProfile;
  const count=profile?.slot_ids?.length||profile?.contracts?.find(c=>c.status==='signed')?.slots?.length||1;
  return weeklyPickerMarkup(slots,{name:'cal_student_slot',selected:selectedIds,occupied:booked,limit:count});
 }

 function updateStudentScheduleModeUI(form){
  if(!form||form.id!=='calStudentSlotsForm'||!form.elements?.cal_from_date)return;
  const hasUntil=!!form.elements?.cal_has_until_date?.checked;
  const untilField=form.querySelector?.('#calUntilDateField');
  const untilInput=form.elements?.cal_until_date;
  const fromVal=form.elements?.cal_from_date?.value||today();
  if(untilField?.style)untilField.style.display=hasUntil?'flex':'none';
  if(untilInput){
   untilInput.min=fromVal||today();
   if(hasUntil&&(!untilInput.value||untilInput.value<fromVal))untilInput.value=fromVal;
  }
  const untilVal=untilInput?.value||'';
  const summary=form.querySelector?.('#calScheduleModeSummary');
  if(!summary)return;
  const checked=[...(form.querySelectorAll?.('input[name="cal_student_slot"]:checked')||[])].map(el=>data().slots.find(s=>s.id===el.value)).filter(Boolean);
  const chosenLabel=checked.length?checked.map(s=>`${shortDays[s.weekday]} às ${niceTime(s.time)}`).join(' e '):'o(s) horário(s) selecionado(s)';
  const habitualSlots=(state.studentProfile?.current_slots||[]).map(s=>`${shortDays[s.weekday]} às ${niceTime(s.time)}`).join(' e ')||'o horário atual';
  if(!hasUntil){
   if(!fromVal||fromVal<=today()){
    summary.innerHTML=`Todas as próximas aulas regulares passarão definitivamente para <strong>${safe(chosenLabel)}</strong>.`;
   }else{
    summary.innerHTML=`As aulas anteriores a <strong>${dateBR(fromVal)}</strong> permanecem em <strong>${safe(habitualSlots)}</strong>. A partir de <strong>${dateBR(fromVal)}</strong>, passam definitivamente para <strong>${safe(chosenLabel)}</strong>.`;
   }
  }else if(fromVal&&untilVal&&fromVal===untilVal){
   const d=parse(fromVal),dow=d.getDay(),mon=shift(fromVal,dow===0?-6:1-dow),sun=shift(mon,6),nextMon=shift(mon,7);
   summary.innerHTML=`Alteração temporária somente na semana de <strong>${dateBR(mon)} a ${dateBR(sun)}</strong> para <strong>${safe(chosenLabel)}</strong>. A partir de <strong>${dateBR(nextMon)}</strong>, volta automaticamente para <strong>${safe(habitualSlots)}</strong>.`;
  }else if(fromVal&&untilVal){
   summary.innerHTML=`Alteração temporária: de <strong>${dateBR(fromVal)}</strong> até <strong>${dateBR(untilVal)}</strong> as aulas serão em <strong>${safe(chosenLabel)}</strong>. Após essa data, voltam automaticamente para <strong>${safe(habitualSlots)}</strong>.`;
  }else{
   summary.textContent='Informe a data de início e a data de fim dessa alteração.';
  }
 }

 function editStudentSlots(id){
  const profile=state.studentProfile;
  if(!profile||profile.id!==id)throw new Error('Abra o perfil do aluno antes de alterar os horários.');
  const current=profile.contracts?.find(c=>c.status==='signed');
  if(!current)throw new Error('O aluno não possui matrícula assinada disponível.');
  const teacher=profile.teacher_id||current.teacher_id;
  const teachers=data().teachers.filter(t=>t.active||t.id===teacher).sort((a,b)=>a.name.localeCompare(b.name,'pt-BR'));
  const teacherField=canAdmin()?`<label class="field wide"><span>Professor responsável</span><select name="cal_student_teacher" required>${teachers.map(t=>`<option value="${safeAttr(t.id)}" ${t.id===teacher?'selected':''} ${t.active?'':'disabled'}>${safe(t.name)}</option>`).join('')}</select></label>`:`<div class="field wide"><span>Professor responsável</span><strong>${safe(teacherName(teacher))}</strong></div><input type="hidden" name="cal_student_teacher" value="${safeAttr(teacher)}">`;
  showModal(`<div class="eyebrow">Aluno · Agenda semanal</div><h2>Alterar professor e horários de ${safe(profile.name)}</h2>
  <form id="calStudentSlotsForm" data-id="${safeAttr(id)}" data-teacher="${safeAttr(teacher)}"><div class="form-grid">${teacherField}</div><div class="form-section"><h3>Horários semanais do professor</h3><div class="cal-student-transfer" id="calStudentSlotChoices">${studentSlotChoices(teacher,profile.slot_ids||[])}</div></div>
  <div class="cal-schedule-mode-box">
   <div class="form-grid cal-schedule-mode-dates" id="calScheduleModeDates">
    <label class="field" data-mode-field="from"><span>Data de início da alteração</span><input type="date" name="cal_from_date" min="${safeAttr(today())}" value="${safeAttr(today())}" required></label>
    <label class="field" id="calUntilDateField" data-mode-field="until" style="display:none"><span>Data de fim da alteração</span><input type="date" name="cal_until_date" min="${safeAttr(today())}" value="${safeAttr(shift(today(),14))}"></label>
   </div>
   <label class="cal-until-checkbox">
    <input type="checkbox" name="cal_has_until_date" value="1">
    <span>Definir data de fim (alteração temporária — volta ao horário atual depois)</span>
   </label>
   <div class="cal-schedule-mode-summary" id="calScheduleModeSummary">Todas as próximas aulas regulares passarão definitivamente para os horários selecionados.</div>
  </div>
  <p class="muted">Apenas aulas futuras serão alteradas. O histórico e os contratos assinados serão preservados.</p>
  <div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Revisar alteração</button></div></form>`);
 }

 function record(id){
  const l=lessonById(id);if(!l||l.status!=='scheduled')throw new Error('Aula não está aguardando registro.');
  showModal(`<div class="eyebrow">Registro de aula</div><h2>${safe(l.student_name)} · aula ${l.lesson_number}</h2><form id="calRecordForm" data-id="${id}"><label class="field"><span>Resultado</span><select name="status"><option value="completed">Realizada</option><option value="absent_consumed">Falta — contabilizar aula</option><option value="needs_reschedule">Falta — manter crédito e reagendar</option></select></label><label class="field"><span>Observação</span><input name="note" maxlength="300" placeholder="Opcional"></label><div class="form-footer"><button type="button" class="btn ghost" data-action="close">Cancelar</button><button class="btn" type="submit">Salvar registro</button></div></form>`);
 }
 async function createInvite(teacherId){
  if(!canAdmin())throw new Error('Apenas administradores enviam convites.');
  const t=lookup('teachers',teacherId);if(!t?.email)throw new Error('Cadastre o e-mail do professor.');
  const token=await call('calendar_create_invite',{p_school:school(),p_teacher:teacherId});
  const link=location.origin+location.pathname+'#professor/'+token;
  showModal(`<div class="eyebrow">Convite de professor</div><h2>Convite para ${safe(t.name)}</h2><p class="modal-intro">Válido por 7 dias e utilizável uma única vez. Somente ${safe(t.email)} poderá aceitar.</p><label class="field"><span>Link exclusivo</span><textarea id="calInviteLink" rows="3" readonly>${safe(link)}</textarea></label><div class="form-footer">${control('calCopyInvite','Copiar link','','')}<button type="button" class="btn ghost" data-action="close">Fechar</button></div>`);
 }
 async function action(name,element,event){
  const id=typeof element==='string'?element:element?.dataset?.id;
  if(name==='calSwitchToV9'){
   localStorage.setItem('campanella:cal:v9','true');
   toast('Calendário novo ativado.');
   return renderCalendar();
  }
  if(name==='calSwitchToClassic'){
   localStorage.setItem('campanella:cal:v9','false');
   toast('Retornando ao calendário clássico.');
   return renderCalendar();
  }
  if(name==='calBlockViewInCalendar'){
   if(event)event.stopPropagation();
   const rawList=state.customBlocksList||data().blocks||[];
   const blk=rawList.find(x=>x.id===id)||null;
   const targetDate=element.dataset.date||blk?.from||blk?.start_date||today();
   const targetTo=element.dataset.to||blk?.to||blk?.end_date||targetDate;
   const blockTeacher=element.dataset.teacher||blk?.teacher_id||'';
   closeModal();
   state.page='agenda';
   if(!teacherMode()){ui.page='calendar';}
   if(!teacherMode()&&blockTeacher&&state.teacher!=='all'&&state.teacher!==blockTeacher){
    state.teacher=blockTeacher;
    if(v9&&v9.getState)v9.getState().teacher=blockTeacher;
   }
   state.selected=targetDate;
   state.highlightedBlockId=id||null;
   await ensureRangeLoaded(targetDate,targetTo);
   if(isV9Active()&&v9){
    if(typeof v9.clearStudentMode==='function')v9.clearStudentMode(false);
    if(typeof v9.setHighlightedBlock==='function')v9.setHighlightedBlock(id||null);
    const curMode=v9.getState?.().mode;
    if(curMode==='year'){
     const nextMode=typeof window!=='undefined'&&window.innerWidth<640?'day':'week';
     await v9.setMode(nextMode);
    }
    await v9.setDate(targetDate);
    return renderCalendar();
   }
   return renderCalendar();
  }
  if(name==='calV9OpenStudentCalendar'){
   if(event)event.stopPropagation();
   closeModal();
   // D56: NÃO grava nem sobrescreve localStorage['campanella:cal:v9']. Respeita o calendário já ativo.
   if(isV9Active()&&v9){
    state.page='agenda';
    if(!teacherMode()){ui.page='calendar';}
    await v9.setStudentMode(id,{mode:'month'});
    return renderCalendar();
   }
   return openStudent(id,true);
  }
  if(name==='calOpenStudentProfile'){
   if(event)event.stopPropagation();
   closeModal();
   return openStudent(id,true);
  }
  if(name==='calProfileMainTab'){
   setProfileTab(element.dataset.tab||'sobre');
   if(v9&&v9.clearSelection)v9.clearSelection();
   return renderCalendar();
  }
  if(name==='calProfileReportSubtab'){
   state.profileReportSubtab=element.dataset.subtab||'diary';
   return renderCalendar();
  }
  if(name==='calProfileOpenPending'){
   setProfileTab('calendario');
   state.profileCalTab='list';
   state.studentLessonsTab='pending';
   return renderCalendar();
  }
  if(name==='calProfileCalTab'){
   state.profileCalTab=element.dataset.tab;
   if(v9&&v9.clearSelection)v9.clearSelection();
   return renderCalendar();
  }
  if(name==='calOpenClassReport'||name==='ccOpenReportRow'){
   if(event)event.stopPropagation();
   const lessonId=element.dataset.id;
   closeModal();
   return classReport.openDrawer(lessonId,{onSaved:()=>reload()});
  }
  if(name==='calOpenStudentPortalModal'){
   const stId=element.dataset.id||id||state.studentProfile?.id;
   const stName=element.dataset.name||state.studentProfile?.name||'Aluno';
   const duoId=element.dataset.duoId||null;
   const duoName=element.dataset.duoName||null;
   return studentPortal.openModal(stId,{studentName:stName,duoPartnerId:duoId,duoPartnerName:duoName});
  }
  if(['calPortalSwitchStudent','calPortalCopy','calPortalToggleCount','calPortalRegenerate','calPortalRevoke'].includes(name)){
   return studentPortal.handleAction(name,element);
  }
  if(name==='ccChangeReportFilter'){
   state.reportFilterPeriod=element.value;
   return renderCalendar();
  }
  if(name==='ccToggleReportHomework'){
   state.reportOnlyHomework=!!element.checked;
   return renderCalendar();
  }
  if(name==='ccToggleReportUnrecorded'){
   state.reportOnlyUnrecorded=!!element.checked;
   return renderCalendar();
  }
  if(name==='ccToggleSortDir'){
   state.reportSortDir=state.reportSortDir==='asc'?'desc':'asc';
   return renderCalendar();
  }
  if(name==='calProfileCalNav'){
   const dir=element.dataset.dir;
   const cur=state.profileCalDate||today();
   if(dir==='today')state.profileCalDate=today();
   else if(dir==='prev')state.profileCalDate=monthShift(cur,-1);
   else if(dir==='next')state.profileCalDate=monthShift(cur,1);
   else if(dir==='prevYear'||dir==='prev12')state.profileCalDate=monthShift(cur,-12);
   else if(dir==='nextYear'||dir==='next12')state.profileCalDate=monthShift(cur,12);
   else if(dir==='prev6')state.profileCalDate=monthShift(cur,-6);
   else if(dir==='next6')state.profileCalDate=monthShift(cur,6);
   if(v9&&v9.ensureYearLoaded){
    const yr=Number(String(state.profileCalDate||today()).slice(0,4));
    await v9.ensureYearLoaded(yr).catch(()=>{});
    await v9.ensureYearLoaded(yr+1).catch(()=>{});
   }
   return renderCalendar();
  }
  if(name==='calProfileCalSelectMonth'){
   state.profileCalTab='month';
   state.profileCalDate=element.dataset.month;
   if(v9&&v9.clearSelection)v9.clearSelection();
   return renderCalendar();
  }
  if(name==='calProfileCalSelectDay'){
   state.profileCalTab='month';
   state.profileCalDate=element.dataset.date;
   if(v9&&v9.clearSelection)v9.clearSelection();
   return renderCalendar();
  }
  if(name.startsWith('calV9')&&v9){
   return v9.action(name,element,event);
  }
  if(name==='calCopyInvite'){await navigator.clipboard.writeText(document.getElementById('calInviteLink')?.value||'');return toast('Link copiado.');}
  if(name==='calInviteTeacher')return createInvite(id);
  if(name==='calAdoptLegacyOpen')return legacyAdoptionModal(id);
  if(name==='calSwitchInviteAccount'){await sb.auth.signOut();return inviteLanding(state.inviteToken,null);}
  if(name==='calTeacherHome')return reload();
  if(name==='calTeacherPage'){
   state.page=element.dataset.page||'agenda';
   state.studentProfile=null;state.studentId=null;
   // D87: na aba Horários, usa state.slotsTeacher sem poluir o filtro global state.teacher da Agenda
   if(state.page==='slots'&&!teacherMode()&&!state.slotsTeacher){
    state.slotsTeacher=(state.teacher&&state.teacher!=='all')?state.teacher:(data().teachers.find(t=>t.active)?.id||'all');
   }
   if(state.page==='blocks')await loadHistoricalBlocks();
   return renderCalendar();
  }
  if(name==='calStudentLessonsTab'){const tab=element.dataset.tab||'future';state.studentLessonsTab=tab;const root=element.closest?.('.cal-lessons-tabs-section');if(root){root.querySelectorAll('[data-action="calStudentLessonsTab"]').forEach(b=>b.classList.toggle('is-active',b.dataset.tab===tab));root.querySelectorAll('[data-lessons-tab-panel]').forEach(p=>{p.style.display=p.dataset.lessonsTabPanel===tab?'block':'none';});}return;}
  if(name==='calTeacherSettingsTab'){state.settingsTab=element.dataset.tab||'profile';return renderCalendar();}
  if(name==='calSendPasswordRecovery'){const email=ui.user?.email;if(!email)throw new Error('E-mail de acesso indisponível');const url=new URL(location.href);url.hash='';url.search='?recuperar=1';const {error}=await sb.auth.resetPasswordForEmail(email,{redirectTo:url.toString()});if(error)throw error;toast('Enviamos as instruções para o e-mail cadastrado.');return;}
  if(name==='calStudentDetails')return studentDetail(id);
  if(name==='calStudentBack'){if(teacherMode()){state.page='students';return renderCalendar();}state.page='students';return renderCalendar();}
  if(name==='calEditSlot')return editSlot(id);
  if(name==='calEditStudentSlots')return editStudentSlots(id);
  if(name==='calSwitchTeacherSchool')return switchTeacherSchool(id);
  if(name==='calNewSlot'||name==='calNewWeeklySlot')return newSlot({kind:'weekly'});
  if(name==='calNewBulkSlots')return newBulkSlots();
  if(name==='calBulkSelectAllDays'){
   const form=element.closest('form');
   if(form){form.querySelectorAll('input[name="bulk_weekday"]').forEach(i=>i.checked=true);updateBulkSlotPreview(form);}
   return;
  }
  if(name==='calBulkSelectWorkDays'){
   const form=element.closest('form');
   if(form){form.querySelectorAll('input[name="bulk_weekday"]').forEach(i=>{const v=Number(i.value);i.checked=v>=1&&v<=5;});updateBulkSlotPreview(form);}
   return;
  }
  if(name==='calBulkClearDays'){
   const form=element.closest('form');
   if(form){form.querySelectorAll('input[name="bulk_weekday"]').forEach(i=>i.checked=false);updateBulkSlotPreview(form);}
   return;
  }
  if(name==='calNewOneOff')return newSlot({kind:'single',date:state.selected});
  if(name==='calSlotDetails')return slotDetail(id);
  if(name==='calCreateWeeklyAt'){
   const rect=element.getBoundingClientRect();
   const min=Number(element.dataset.minutes)||420,total=Number(element.dataset.total)||840;
   const clickY=event?.clientY==null?0:event.clientY-rect.top;
   const y=Math.max(0,Math.min(rect.height-1,clickY));
   const minutes=Math.max(0,Math.min(23*60+45,Math.floor((min+y/rect.height*total)/15)*15));
   const time=String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
   return newSlot({kind:'weekly',weekday:Number(element.dataset.weekday),time});
  }
  if(name==='calNewBlock')return newBlock();
  if(name==='calLesson')return lessonDetail(id);
  if(name==='calCancelLesson'){
   if(typeof finishBusy==='function')finishBusy();
   const l=data().lessons.find(x=>x.id===id)||lessonById(id);
   const msg=`Deseja cancelar a aula ${l?`#${l.lesson_number} de ${l.student_name}`:''}?\n\nEm pacotes fechados, a aula não é perdida: se houver vaga dentro da vigência atual do contrato, ela será realocada; caso contrário, ficará pendente para reagendamento (sem alterar a data de término do contrato). Em recorrência, a aula é cancelada.`;
   if(!await window.campanellaConfirm(msg,'Cancelar aula','Confirmar cancelamento'))return;
   if(typeof startBusy==='function')startBusy();
   const res=await call('calendar_cancel_lesson',{p_lesson:id,p_reason:'Cancelada pelo professor'});
   closeModal();
   if(res?.action==='pushed_to_end'){
    toast(`Aula cancelada nesta data e realocada dentro da vigência do pacote (${res.new_date?dateBR(res.new_date):'próxima vaga'}).`);
   }else if(res?.action==='needs_reschedule'){
    toast('Aula cancelada nesta data e mantida pendente para reagendamento dentro da vigência (saldo do pacote preservado).');
   }else{
    toast('Aula cancelada com sucesso.');
   }
   return reload();
  }
  if(name==='calDeleteLesson'){
   if(typeof finishBusy==='function')finishBusy();
   const l=data().lessons.find(x=>x.id===id)||lessonById(id);
   const msg=`Deseja remover a aula futura ${l?`#${l.lesson_number} de ${l.student_name}`:''} da agenda? A aula deixará de aparecer na grade, preservando o histórico de alterações no sistema (aulas com Class Report não podem ser excluídas).`;
   if(!await window.campanellaConfirm(msg,'Excluir aula','Excluir'))return;
   if(typeof startBusy==='function')startBusy();
   await call('calendar_delete_lesson',{p_lesson:id});
   closeModal();
   toast('Aula removida da agenda (histórico preservado).');
   return reload();
  }
  if(name==='calPauseDetail')return pauseDetail(id);
  if(name==='calCancelStudentPause'){
   if(typeof finishBusy==='function')finishBusy();
   const rawList=data().pauses||[];
   const p=rawList.find(x=>x.id===id);
   const msg=`Cancelar a pausa de ${p?.student_name||'aluno'} (de ${p?dateBR(p.from):''} a ${p?dateBR(p.to):''})? Atenção: as aulas já empurradas para o final do pacote serão mantidas no fim do cronograma.`;
   if(!await window.campanellaConfirm(msg,'Cancelar pausa do aluno','Confirmar cancelamento'))return;
   if(typeof startBusy==='function')startBusy();
   await call('calendar_cancel_student_pause',{p_pause:id});
   closeModal();
   toast('Pausa cancelada com sucesso. Aulas mantidas no fim do cronograma.');
   return reload();
  }
  if(name==='calNewStudentPause'){
   return newStudentPauseModal(element.dataset.student||null, element.dataset.date||null, {
    toDate: element.dataset.to||null,
    teacherId: element.dataset.teacher||undefined
   });
  }
  if(name==='calStudentScheduleAt'){
   return openStudentScheduleModal(element.dataset.date||today(), element.dataset.student||state.studentId||null);
  }
  if(name==='calDayMenu'||name==='calOpenDayMenu'){
   return openDayMenu(element.dataset.date,{
    teacherId: element.dataset.teacher||undefined,
    studentId: element.dataset.student||undefined
   });
  }
  if(name==='calDayMenuViewDay'){
   const targetDate=element.dataset.date||state.selected||today();
   closeModal();
   state.selected=targetDate;
   if(isV9Active()&&v9){
    await v9.setDate(targetDate);
    await v9.setMode('day');
    return;
   }
   state.mode='day';
   await ensureRangeLoaded(targetDate,targetDate);
   return renderCalendar();
  }
  if(name==='calDayMenuFitReschedule'){
   return openFitRescheduleModal(element.dataset.date||today(),{
    teacherId: element.dataset.teacher||undefined,
    studentId: element.dataset.student||undefined
   });
  }
  if(name==='calFitRescheduleLesson')return reschedule(id,element.dataset.date||today());
  if(name==='calDayMenuNewBlock')return newBlock(element.dataset.date||today(), element.dataset.date||today(), element.dataset.teacher||selectedTeacher());
  if(name==='calDayMenuNewPause'){
   const activeSt=element.dataset.student||state.studentId||(v9&&v9.getState?v9.getState().studentId:null);
   return newStudentPauseModal(activeSt, element.dataset.date||today(), { teacherId: element.dataset.teacher||undefined });
  }
  if(name==='calDayMenuNewOneOff')return newSlot({kind:'single',date:element.dataset.date||today(),teacher:element.dataset.teacher||undefined});
  if(name==='calInterview')return interviewDetail(id);
  if(name==='calOpenInterviewLead'){if(typeof openLead==='function')return openLead(id);return;}
  if(name==='calCompleteInterview'){if(!await window.campanellaConfirm('Confirmar que a entrevista com este lead foi realizada?','Concluir entrevista','Confirmar realização'))return;await call('calendar_complete_interview',{p_appointment:id});closeModal();toast('Entrevista marcada como realizada.');return reload();}
  if(name==='calReschedule')return reschedule(id);
  if(name==='calSkipLesson')return skipLesson(id);
  if(name==='calRecord')return record(id);
  if(name==='calPreview')return previewForm(element);
   if(name==='calBlockDetail')return blockDetail(id);
   if(name==='calCancelBlock'){
    if(typeof finishBusy==='function')finishBusy();
    const rawList=state.customBlocksList||data().blocks||[];
    const b=rawList.find(x=>x.id===id);
    const period=b?`${escapeDate(b.from||b.start_date)} a ${escapeDate(b.to||b.end_date)}`:'';
    const count=b?.affected_count??0;
    const countStr=count===0?'nenhuma aula afetada':`${count} aula(s) afetada(s)`;
    const title=b?.reason?`'${b.reason}'`:'este bloqueio';
    const msg=`Cancelar o bloqueio ${title}${period?' de '+period:''} (${countStr})? As aulas pendentes continuarão aguardando reagendamento individual.`;
    if(!await window.campanellaConfirm(msg,'Cancelar bloqueio','Confirmar cancelamento'))return;
    if(typeof startBusy==='function')startBusy();
    await call('calendar_cancel_block',{p_block:id});
    closeModal();
    await loadHistoricalBlocks();
    toast('Bloqueio cancelado. Aulas pendentes preservadas.');
    return reload();
   }
  if(name==='calRevokeTeacher'){if(!await window.campanellaConfirm('Revogar o acesso docente? O professor perderá o acesso à agenda, sem apagar aulas ou seu cadastro.'))return;await call('calendar_revoke_teacher_access',{p_school:school(),p_teacher:id});toast('Acesso revogado.');return refresh();}
  if(name==='calRemoveSlot'){if(!await window.campanellaConfirm('Desativar este horário? Horários com aulas futuras precisarão ser resolvidos antes.'))return;await call('calendar_deactivate_slot',{p_slot:id});closeModal();toast('Horário desativado.');return reloadCalendarOnly();}
  if(name==='calDeleteSlot'){if(!await window.campanellaConfirm('Excluir DEFINITIVAMENTE este horário da grade? Horários com aulas futuras precisarão ser resolvidos antes.','Excluir horário','Excluir'))return;await call('calendar_delete_slot',{p_slot:id});closeModal();toast('Horário excluído.');return reloadCalendarOnly();}
  if(name==='calUnlockSchedule'){
   const holder=element.closest('.cal-enrollment'),picker=holder?.querySelector('.cal-weekly-picker');
   if(picker){picker.dataset.locked='0';picker.querySelectorAll('[data-weekly-slot-toggle]').forEach(b=>{if(!b.parentElement.classList.contains('is-busy'))b.disabled=false;b.parentElement.classList.remove('is-locked');});element.remove();}
   return;
  }
  if(name==='calRescheduleSelect'){
   state.rescheduleNote=element.closest('form')?.elements.note?.value||'';
   state.rescheduleChoice={date:element.dataset.date,time:element.dataset.time,duration:element.dataset.duration?Number(element.dataset.duration):undefined};
   renderRescheduleModal();return;
  }
  if(['calRescheduleNext','calReschedulePrev','calRescheduleNextMonth'].includes(name)){
   state.rescheduleNote=element.closest('.cal-reschedule-modal')?.querySelector('[name="note"]')?.value||'';
   state.rescheduleDate=name==='calRescheduleNextMonth'?monthShift(state.rescheduleDate,1):shift(state.rescheduleDate,name==='calRescheduleNext'?7:-7);state.rescheduleChoice=null;
   await loadRescheduleWeek();renderRescheduleModal();return;
  }
  if(name==='calMode'){state.mode=element.dataset.mode;return renderCalendar();}
  if(name==='calToday'){state.highlightedBlockId=null;state.selected=today();await load();return renderCalendar();}
  if(name==='calPrev'||name==='calNext'){state.highlightedBlockId=null;const step=name==='calNext'?1:-1;state.selected=state.mode==='day'?shift(state.selected,step):state.mode==='week'?shift(state.selected,step*7):monthShift(state.selected,step);await load();return renderCalendar();}
  if(name==='calOpenDay'){state.selected=element.dataset.date;state.mode='day';return renderCalendar();}
  throw new Error('Ação de calendário não implementada: '+name);
 }
 async function change(element){
  if(element.id==='calBlocksPeriodSelect'){
   state.blocksFilter=element.value;
   await loadHistoricalBlocks();
   return renderCalendar();
  }
  if(element.id==='calTeacherFilter'){
   // D87: separa o filtro da aba Horários do filtro global da Agenda
   if(state.page==='slots')state.slotsTeacher=element.value;
   else state.teacher=element.value;
   return renderCalendar();
  }
  if(element.id==='calV9TeacherFilter'){
   state.teacher=element.value;
   if(v9)return v9.action('calV9TeacherChange',element);
   return renderCalendar();
  }
  // D93: filtros do Class Report e interruptor do Portal do Aluno via change (sem data-action no select/checkbox)
  if(element.id==='ccReportsPeriodFilter'){
   state.reportFilterPeriod=element.value||'all';
   return renderCalendar();
  }
  if(element.id==='ccReportsHomeworkFilter'){
   state.reportOnlyHomework=!!element.checked;
   return renderCalendar();
  }
  if(element.id==='ccReportsUnrecordedFilter'){
   state.reportOnlyUnrecorded=!!element.checked;
   return renderCalendar();
  }
  if(element.id==='splShowLessonCount'){
   return studentPortal.handleAction('calPortalToggleCount',element);
  }
  if(element.form?.id==='calStudentPauseForm'){
   element.form.dataset.previewed='0';
   state.pausePreview=null;
   const box=element.form.querySelector('#calPausePreviewBox');
   if(box)box.innerHTML='';
   const btn=element.form.querySelector('#calPauseSubmitBtn');
   if(btn)btn.textContent='Ver prévia do impacto';
   return;
  }
  if(element.form?.id==='calBulkSlotForm'){updateBulkSlotPreview(element.form);return;}
  if(element.name==='cal_student_teacher'&&element.form?.id==='calStudentSlotsForm'){
   const host=element.form.querySelector('#calStudentSlotChoices');
   if(host)host.innerHTML=studentSlotChoices(element.value,element.value===element.form.dataset.teacher?(state.studentProfile?.slot_ids||[]):[]);
   updateStudentScheduleModeUI(element.form);
   return;
  }
  if(['cal_has_until_date','cal_from_date','cal_until_date','cal_student_slot'].includes(element.name)&&element.form?.id==='calStudentSlotsForm'){updateStudentScheduleModeUI(element.form);return;}
  if(element.name==='teacher_id'&&['manualEnrollmentForm','crmLeadFicheForm','renewForm','contractAddendumForm'].includes(element.form?.id)){updateFormPicker(element.form);return autoPreview(element.form);}
  if(element.name==='start_date'){
   if(element.form?.elements.cal_start_date)element.form.elements.cal_start_date.value=element.value;
   if(element.form?.elements.end_date&&element.form.elements.enrollment_mode?.value!=='recurrence')element.form.elements.end_date.dataset.calManualEdited='0';
   return autoPreview(element.form);
  }
  if(['cal_slot','cal_start_date','lessons_count'].includes(element.name)){
   if(element.name==='cal_slot'&&element.form?.elements.enrollment_mode?.value==='recurrence'){
    const checked=element.form.querySelectorAll('input[name="cal_slot"]:checked').length;
    if(element.form.elements.weekly_frequency)element.form.elements.weekly_frequency.value=checked||'1';
   }
   if(element.form?.elements.end_date&&element.form.elements.enrollment_mode?.value!=='recurrence')element.form.elements.end_date.dataset.calManualEdited='0';
   return autoPreview(element.form);
  }
  if(element.name==='end_date'&&element.form?.querySelector('.cal-enrollment')){
   if(element.form.elements.enrollment_mode?.value==='recurrence')element.dataset.recurrenceManual='1';
   else element.dataset.calManualEdited='1';
   return autoPreview(element.form);
  }
  if(element.name==='cal_manual_end')element.dataset.calManualEdited='1';
  if(element.name==='reason_preset'){const custom=element.form?.querySelector('[data-custom-reason]');if(custom)custom.style.display=element.value==='Outro'?'block':'none';}
 }
 async function submit(f){
  if(f.id==='calTeacherSignup'){
   const email=f.elements.email.value.trim(),password=f.elements.password.value;
   if(password.length<8||password!==f.elements.confirm.value)throw new Error('As senhas devem coincidir e ter ao menos 8 caracteres.');
   const token=cleanInviteToken(state.inviteToken||localStorage.getItem('campanella:v6:convite'));
   state.inviteToken=token;
   if(token)localStorage.setItem('campanella:v6:convite',token);
   localStorage.setItem('campanella:v6:convite_email',email);
   localStorage.setItem('campanella:v6:convite_signup_done',email.toLowerCase());
   const redirect=location.origin+location.pathname+'?professor='+encodeURIComponent(token);
   const {data:signup,error}=await sb.auth.signUp({email,password,options:{emailRedirectTo:redirect}});
   if(error)throw error;
   if(signup.session){await call('calendar_accept_invite',{p_token:token});localStorage.removeItem('campanella:v6:convite');localStorage.removeItem('campanella:v6:convite_signup_done');history.replaceState({},'',location.pathname);return initialize();}
   document.getElementById('app').innerHTML=authWrap(`<div class="eyebrow">Quase lá</div><h2>Confirme seu e-mail</h2><p class="muted">Enviamos um link de confirmação para <strong>${safe(email)}</strong>. Clique no link recebido por e-mail e, em seguida, entre abaixo com sua senha para abrir o calendário.</p><form id="calTeacherLogin" class="auth-form" style="margin-top:16px"><label class="field"><span>E-mail</span><input name="email" type="email" value="${safe(email)}" readonly></label><label class="field"><span>Senha cadastrada</span><input name="password" type="password" required></label><button class="btn" type="submit">Já confirmei meu e-mail · Entrar</button></form><button class="btn ghost" style="margin-top:10px" data-action="backLogin">Voltar ao login</button>`);return;
  }
  if(f.id==='calTeacherLogin'){
   const {error}=await sb.auth.signInWithPassword({email:f.elements.email.value.trim(),password:f.elements.password.value});if(error)throw error;
   const token=cleanInviteToken(state.inviteToken||localStorage.getItem('campanella:v6:convite'));
   if(token){
    try{await call('calendar_accept_invite',{p_token:token});}
    catch(e){
     try{await call('accept_my_pending_invites');}catch(_){}
     const access=await getTeacherAccess().catch(()=>[]);
     if(!access.length)throw e;
    }
   }else{
    try{await call('accept_my_pending_invites');}catch(_){}
   }
   localStorage.removeItem('campanella:v6:convite');
   localStorage.removeItem('campanella:v6:convite_signup_done');
   history.replaceState({},'',location.pathname);
   return initialize();
  }
  if(f.id==='calAdoptLegacyForm'){
   const completed=Number(f.elements.completed_before.value),slots=[...f.querySelectorAll('input[name="cal_slot"]:checked')].map(x=>x.value);
   if(!Number.isInteger(completed)||completed<0||completed>Number(f.dataset.total))throw new Error('Informe a quantidade correta de aulas já realizadas');
   if(completed<Number(f.dataset.total)&&!slots.length)throw new Error('Escolha os horários para as aulas restantes');
   const result=await call('calendar_adopt_legacy',{p_contract:f.dataset.id,p_start:f.elements.cal_start_date?.value||today(),p_completed:completed,p_slots:slots});
   closeModal();toast(`${result.scheduled} aula(s) restantes incluídas sem alterar o contrato original.`);return reload();
  }
  if(f.id==='calStudentSlotsForm'){
   const profile=state.studentProfile;
   if(!profile||profile.id!==f.dataset.id)throw new Error('O perfil do aluno foi alterado. Abra-o novamente.');
   const newTeacher=f.elements.cal_student_teacher.value,oldTeacher=profile.teacher_id||profile.contracts?.find(c=>c.status==='signed')?.teacher_id;
   const teacherChanged=newTeacher!==oldTeacher;
   if(teacherChanged&&!canAdmin())throw new Error('Somente o administrador pode transferir alunos para outro professor.');
   const selected=[...f.querySelectorAll('input[name="cal_student_slot"]:checked')].map(el=>el.value);
   const expectedCount=profile.slot_ids?.length||profile.contracts?.find(c=>c.status==='signed')?.slots?.length||1;
   if(selected.length!==expectedCount)throw new Error(`Selecione ${expectedCount} horário(s) semanais, conforme o pacote atual.`);
   const rawFrom=f.elements.cal_from_date?.value||'';
   const hasUntil=!!f.elements.cal_has_until_date?.checked;
   const rawUntil=f.elements.cal_until_date?.value||'';
   let fromDate=null,untilDate=null;
   if(rawFrom&&rawFrom<today())throw new Error('A data de início não pode ser anterior a hoje.');
   if(hasUntil){
    if(!rawFrom||!rawUntil)throw new Error('Informe a data de início e a data de fim dessa alteração.');
    if(rawUntil<rawFrom)throw new Error('A data de fim não pode ser anterior à data de início.');
    fromDate=rawFrom;untilDate=rawUntil;
   }else if(rawFrom&&rawFrom>today()){
    fromDate=rawFrom;
   }
   const hasDiffFutureLessons=(profile.contracts||[]).some(c=>c.status==='signed'&&(c.lessons||[]).some(l=>['scheduled','reserved'].includes(l.status)&&l.date>=today()&&!l.manual_override&&((l.slot_id&&!selected.includes(l.slot_id))||(l.teacher_id&&l.teacher_id!==newTeacher))));
   if(!fromDate&&!untilDate&&!teacherChanged&&!hasDiffFutureLessons&&selected.length===(profile.slot_ids||[]).length&&selected.every(v=>(profile.slot_ids||[]).includes(v))){closeModal();return;}
   const periodNote=untilDate?(fromDate===untilDate?` somente na semana de ${dateBR(fromDate)} (voltando ao horário habitual na semana seguinte)`:` de ${dateBR(fromDate)} até ${dateBR(untilDate)} (voltando ao horário habitual depois)`):fromDate?` a partir de ${dateBR(fromDate)}`:'';
   const message=teacherChanged?
    `Transferir ${profile.name} de ${teacherName(oldTeacher)} para ${teacherName(newTeacher)}${periodNote}? As aulas futuras regulares passarão para os horários escolhidos do novo professor. Aulas já realizadas continuarão associadas ao professor anterior e os reagendamentos individuais futuros precisarão ser combinados novamente. Os contratos assinados não serão alterados.`:
    `Alterar os horários semanais de ${profile.name}${periodNote}? As aulas futuras regulares serão recalculadas nos horários escolhidos. Aulas realizadas e reagendamentos individuais serão preservados. Os demais alunos não serão afetados.`;
   if(!await window.campanellaConfirm(message,teacherChanged?'Transferir professor responsável':'Alterar agenda do aluno',teacherChanged?'Confirmar transferência':'Confirmar alteração'))return;
   const rpcArgs={p_school:school(),p_student:profile.id,p_teacher:newTeacher,p_slots:selected};
   if(fromDate){rpcArgs.p_from_date=fromDate;rpcArgs.p_until_date=untilDate;}
   const result=await call('calendar_update_student_schedule',rpcArgs);
   closeModal();toast(`${Number(result.updated)||0} aula(s) atualizada(s)${Number(result.pending)||0?` · ${Number(result.pending)} pendente(s) de reagendamento`:''}.`);
   await reload();
   // A troca de professor revoga o acesso do antigo docente a este perfil.
   if(teacherMode()&&teacherChanged){state.page='students';state.studentId=null;state.studentProfile=null;return renderCalendar();}
   await openStudent(profile.id,false);
   if(teacherMode())state.page='student-profile';
   else {ui.page='student-profile';ui.studentId=profile.id;}
   return render();
  }
  if(f.id==='calEditSlotForm'){
   const v=f.elements,slot=data().slots.find(s=>s.id===f.dataset.id);
   if(!slot)throw new Error('Horário não encontrado.');
   const weekday=Number(v.weekday.value),start=v.start_time.value,duration=Number(v.duration.value);
   if(slot.weekday===weekday&&niceTime(slot.time)===start&&Number(slot.duration)===duration){closeModal();return;}
   const impact=await call('calendar_slot_edit_impact',{p_slot:slot.id});
   const warn=`Alterar ${weekNames[slot.weekday]} às ${niceTime(slot.time)} para ${weekNames[weekday]} às ${start}?\n\n${Number(impact.lessons)||0} aula(s) futura(s) de ${Number(impact.students)||0} aluno(s) serão atualizadas automaticamente. Aulas realizadas e reagendamentos individuais serão preservados. Se houver conflitos, nada será salvo. Confirme somente depois de combinar a mudança com os alunos.`;
   if(!await window.campanellaConfirm(warn,'Alterar horário dos alunos','Confirmar mudança'))return;
   const result=await call('calendar_edit_weekly_slot',{p_slot:slot.id,p_weekday:weekday,p_start:start,p_duration:duration});
   closeModal();toast(`Horário alterado. ${Number(result.updated)||0} aula(s) futura(s) atualizada(s).`);return reloadCalendarOnly();
  }
  if(f.id==='calSlotForm'){
   const v=f.elements;
   await call('calendar_add_slot',{p_school:school(),p_teacher:teacherMode()?ui.teacherId:v.teacher_id.value,
    p_weekday:f.dataset.kind==='single'?null:Number(v.weekday.value),p_start:v.start_time.value,
    p_duration:Number(v.duration.value),p_date:f.dataset.kind==='single'?v.slot_date.value:null});closeModal();toast('Horário criado.');return reloadCalendarOnly();
  }
  if(f.id==='calBulkSlotForm'){
   const vals=extractBulkFormValues(f);
   const plan=computeBulkSlotPlan(vals);
   if(plan.error)throw new Error(plan.error);
   if(!plan.toCreate.length)throw new Error('Todos os horários desse intervalo já estão cadastrados ou conflitam com horários existentes.');
   await Promise.all(plan.toCreate.map(item=>call('calendar_add_slot',{
    p_school:school(),
    p_teacher:vals.teacherId,
    p_weekday:item.weekday,
    p_start:item.time,
    p_duration:item.duration,
    p_date:null
   })));
   closeModal();
   const skippedNote=plan.skipped.length?` (${plan.skipped.length} já existente(s) ignorado(s))`:'';
   toast(`${plan.toCreate.length} horário(s) cadastrado(s) com sucesso${skippedNote}.`);
   return reloadCalendarOnly();
  }
  if(f.id==='calBlockForm'){
   const v=f.elements,teacher=teacherMode()?ui.teacherId:(v.teacher_id.value||null);
   const args={p_school:school(),p_teacher:teacher,p_from:v.from.value,p_to:v.to.value,
    p_start:v.start_time.value||null,p_end:v.end_time.value||null};
   if((args.p_start===null)!==(args.p_end===null))throw new Error('Informe ambas as horas ou deixe ambas vazias.');
   const reason=(v.reason_preset.value==='Outro'?v.reason_custom.value:v.reason_preset.value).trim();
   if(!reason)throw new Error('Informe o motivo do bloqueio.');
   const rawCount=await call('calendar_block_impact',args);
   const count=typeof rawCount==='object'&&rawCount!==null?(rawCount.count??rawCount.impact??0):Number(rawCount||0);
   const isAllPast=v.to.value<today();
   const isCross=v.from.value<today()&&v.to.value>=today();
   let msg='';
   let title='Confirmar bloqueio';
   if(isAllPast){
    title='Registrar bloqueio passado';
    msg=`Este bloqueio é inteiramente no passado (de ${dateBR(v.from.value)} a ${dateBR(v.to.value)}). Nenhuma aula já realizada será alterada; o registro servirá como histórico para cálculos de matrículas em andamento. Deseja registrar?`;
   }else if(isCross){
    msg=`Este bloqueio inicia no passado (${dateBR(v.from.value)}) e vai até ${dateBR(v.to.value)}. As aulas já realizadas no passado não serão alteradas. ${count>0?`${count} aula(s) futura(s) ficarão pendentes para reagendamento individual.`:'Nenhuma aula futura será afetada.'} Deseja confirmar?`;
   }else{
    msg=count>0?`Este bloqueio afetará ${count} aula(s). Todas ficarão pendentes para reagendamento individual.`:'Nenhuma aula será afetada. Deseja criar este bloqueio mesmo assim?';
   }
   if(!await window.campanellaConfirm(msg,title))return;
   const result=await call('calendar_create_block',{...args,p_reason:reason});
   await loadHistoricalBlocks();
   closeModal();
   const pendingCount=typeof result==='object'&&result!==null?(result.pending??result.count??0):0;
   toast(`Bloqueio criado.${isAllPast?' Histórico registrado com sucesso.':` ${pendingCount} aula(s) para reagendar individualmente.`}`);
   return reload();
  }
  if(f.id==='calRescheduleForm'){
   const v=f.elements;if(!v.date.value||!v.time.value||!state.rescheduleChoice)throw new Error('Selecione um horário livre no calendário.');
   const durTxt=state.rescheduleChoice?.duration?` (${state.rescheduleChoice.duration} min)`:'';
   if(!await window.campanellaConfirm(`Reagendar esta aula para ${dateBR(v.date.value)} às ${v.time.value}${durTxt}?`, 'Confirmar nova aula'))return;
   await call('calendar_reschedule',{p_lesson:f.dataset.id,p_date:v.date.value,p_time:v.time.value,p_note:v.note.value});
   closeModal();toast('Aula reagendada individualmente.');return reload();
  }
  if(f.id==='calRecordForm'){
   await call('calendar_record_lesson',{p_lesson:f.dataset.id,p_status:f.elements.status.value,p_note:f.elements.note.value});
   closeModal();toast('Resultado da aula registrado.');return reload();
  }
  if(f.id==='calStudentPauseForm'){
   const v=f.elements;
   const stId=(v.student_id?.value||(v.student_id instanceof NodeList||Array.isArray(v.student_id)?Array.from(v.student_id).map(e=>e.value).find(Boolean):'')||f.querySelector('[name="student_id"]')?.value||'').trim();
   const from=v.from.value;
   const to=v.to.value;
   const reason=(v.reason.value||'').trim();
   const pauseMode=v.pause_mode?.value||'push';
   if(!stId)throw new Error('Selecione o aluno.');
   if(!from||!to||to<from)throw new Error('Confira o período de início e término da pausa.');
   if(reason.length<2)throw new Error('Descreva o motivo da pausa (mínimo 2 caracteres).');
   if(teacherMode()&&from<today())throw new Error('Professor não pode criar pausa com data de início no passado.');

   const previewKey=`${stId}|${from}|${to}|${pauseMode}`;
   // Etapa 1: Prévia / dry-run obrigatória antes de gravar (D55)
   if(f.dataset.previewed!=='1'||state.pausePreview?.key!==previewKey){
    if(typeof startBusy==='function')startBusy();
    const impact=await call('calendar_student_pause_impact',{
     p_school:school(),
     p_student:stId,
     p_from:from,
     p_to:to,
     p_mode:pauseMode
    });
    if(typeof finishBusy==='function')finishBusy();
    state.pausePreview={key:previewKey,impact};
    f.dataset.previewed='1';
    const box=f.querySelector('#calPausePreviewBox');
    const lessons=Array.isArray(impact?.lessons)?impact.lessons:[];
    const duoWarn=impact?.is_duo?`<div class="inline-note" style="margin-bottom:8px;background:#fef3c7;border-color:#f59e0b;color:#92400e;"><strong>👥 Atenção — matrícula em dupla${impact.partner_name?` (com ${safe(impact.partner_name)})`:''}:</strong> esta pausa afetará as aulas da dupla inteira.</div>`:'';
    const pastWarn=impact?.is_past_range?`<div class="inline-note" style="margin-bottom:8px;background:#e0f2fe;border-color:#38bdf8;color:#075985;"><strong>Período com início no passado:</strong> ${impact.past_skipped_count||0} aula(s) passada(s) no intervalo não serão alteradas. Apenas aulas futuras entram no impacto abaixo.</div>`:'';
    const overflowReschedCount=impact?.effective_mode==='push'?lessons.filter(it=>it.outcome==='reschedule').length:0;
    const endDateWarn=overflowReschedCount>0?`<div class="inline-note" style="margin-bottom:8px;background:#fef3c7;border-color:#f59e0b;color:#92400e;"><strong>Vigência preservada:</strong> ${overflowReschedCount} aula(s) ultrapassariam o término do contrato${impact.contract_end_date?` (${escapeDate(impact.contract_end_date)})`:''} e ficarão pendentes para reagendamento — a data de término do contrato não será alterada.</div>`:'';
    const modeDesc=impact?.effective_mode==='cancel'
     ? 'Contrato de <b>recorrência</b>: as aulas futuras do período serão <b>canceladas</b>.'
     : (impact?.effective_mode==='reschedule'
      ? 'Pacote fechado (modo <b>a reagendar</b>): as aulas futuras ficarão pendentes para reagendamento.'
      : 'Pacote fechado (modo <b>empurrar</b>): as aulas futuras serão realocadas dentro da vigência do contrato; o que ultrapassar o término fica pendente para reagendamento.');
    const listHtml=lessons.length
     ? `<div class="table-wrap" style="max-height:200px;overflow-y:auto;margin-top:8px;"><table class="data-table"><thead><tr><th>Aula</th><th>Data atual</th><th>O que acontece</th></tr></thead><tbody>${lessons.map(it=>`<tr><td><b>#${safe(it.lesson_number)}</b></td><td>${escapeDate(it.old_date)} ${safe(it.old_time||'')}</td><td>${it.outcome==='cancel'?'Cancelada (recorrência)':it.outcome==='reschedule'?(impact?.effective_mode==='push'?'Pendente para reagendamento (ultrapassa vigência)':'Deixada a reagendar'):`Empurrada para <strong>${escapeDate(it.new_date)} ${safe(it.new_time||'')}</strong>`}</td></tr>`).join('')}</tbody></table></div>`
     : `<p class="muted small" style="margin:6px 0 0 0;">Nenhuma aula futura agendada será alterada neste período.</p>`;
    if(box){
     box.innerHTML=`<div class="cal-pause-preview" style="padding:12px;border:1px solid var(--cc-border,#cbd5e1);border-radius:8px;background:var(--bg-card,#f8fafc);">${duoWarn}${pastWarn}${endDateWarn}<div style="font-size:13px;"><strong>Prévia do impacto (${lessons.length} aula${lessons.length===1?'':'s'} futura${lessons.length===1?'':'s'}):</strong> ${modeDesc}</div>${listHtml}</div>`;
    }
    const btn=f.querySelector('#calPauseSubmitBtn');
    if(btn)btn.textContent='Confirmar pausa do aluno';
    return;
   }

   // Etapa 2: Confirmação real após a prévia
   if(typeof startBusy==='function')startBusy();
   const res=await call('calendar_create_student_pause',{
    p_school:school(),
    p_student:stId,
    p_from:from,
    p_to:to,
    p_reason:reason,
    p_mode:pauseMode
   });
   state.pausePreview=null;
   closeModal();
   const pushed=Number(res?.pushed_count||0);
   const resched=Number(res?.reschedule_count||0);
   const canc=Number(res?.cancelled_count||0);
   const parts=[];
   if(pushed>0)parts.push(`${pushed} empurrada(s) dentro da vigência do pacote`);
   if(resched>0)parts.push(`${resched} deixada(s) a reagendar`);
   if(canc>0)parts.push(`${canc} cancelada(s) (recorrência)`);
   const msg=parts.length
    ? `Pausa criada com sucesso: ${parts.join(', ')}.`
    : 'Pausa criada com sucesso (nenhuma aula futura afetada).';
   toast(msg);
   return reload();
  }
  throw new Error('Formulário desconhecido do calendário');
 }
 v9 = createCalendarV9({
  sb, ui, db, safe, safeAttr, dateBR, today, showModal, closeModal, toast, refresh, render, canAdmin, iconSvg,
  v6: {
   data,
   call,
   load: (bounds) => load(bounds),
   reload: () => reload(),
   ensureRangeLoaded: (f, t) => ensureRangeLoaded(f, t),
   getLoadedBounds: () => state.snapshotBounds || null,
   selectedTeacher: () => selectedTeacher(),
   teacherMode: () => teacherMode(),
   dayView,
   weekView,
   monthView,
   action: (...args) => action(...args),
   renderCalendar: () => renderCalendar(),
   openStudent: (id, show, opts) => openStudent(id, show, opts),
   reschedule: (id, dt) => reschedule(id, dt),
   skipLesson: (id) => skipLesson(id),
   record: (id) => record(id),
   newBlock: (df, dt, dtc) => newBlock(df, dt, dtc),
   blockDetail: (id) => blockDetail(id),
   lessonDetail: (id) => lessonDetail(id),
   interviewDetail: (id) => interviewDetail(id),
   openDayMenu: (date, opts) => openDayMenu(date, opts),
   openFitRescheduleModal: (date, opts) => openFitRescheduleModal(date, opts),
   openPendingReschedulesModal: (opts) => openPendingReschedulesModal(opts),
   openStudentScheduleModal: (date, stId) => openStudentScheduleModal(date, stId),
   newStudentPauseModal: (stId, dt, opts) => newStudentPauseModal(stId, dt, opts),
   pauseDetail: (id) => pauseDetail(id),
   pausesFor: (dt, tc, st) => pausesFor(dt, tc, st),
   canCancelOrDeleteLesson: (l) => canCancelOrDeleteLesson(l),
   setStudentLessonsTab: (tab) => { state.studentLessonsTab = tab; },
   getProfileTab,
   setProfileTab,
   getStudentProfileId: () => state.studentProfile?.id || null,
   getSelected: () => state.selected,
   setSelected: (d) => { state.selected = d; }
  }
 });

 return {data,plan,load,loadSafe,ensureRangeLoaded,clearStudentState,view,teacherShell,renderCalendar,getTeacherAccess,processPendingInvite,enterTeacherIfApplicable,
  inviteLanding,getFormPicker,updateFormPicker,slotIdForSchedule,autoPreview,applyTerms,hasAccess,action,change,submit,refresh:reload,adminNav,
  getOnboardingSnapshot:()=>state.snapshot,studentSchedulePicker,studentSlotChoices,computeBulkSlotPlan,
  studentSummaryFor,studentForContract,classSummaryFor,scheduleForContract,openStudent,studentProfileView,ensureEnrollmentDates,newBlock,blockDetail,
  openDayMenu,openFitRescheduleModal,openPendingReschedulesModal,openStudentScheduleModal,newStudentPauseModal,pauseDetail,pausesFor,lessonDetail,record,reschedule,skipLesson,
  getProfileTab,setProfileTab,getStudentProfileId:()=>state.studentProfile?.id||null,
  getSelected:()=>state.selected,setSelected:(d)=>{state.selected=d;},
  dayView,weekView,monthView,selectedTeacher:()=>selectedTeacher(),v9,classReport,
  async updateTeacherProfile(name){const n=String(name||'').trim();if(n.length<2||n.length>120)throw new Error('Informe um nome válido.');await call('calendar_update_my_teacher_name',{p_school:school(),p_name:n});await load();}};
}
