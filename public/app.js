const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const HEARTBEAT_MS = 15000;

// Duas entradas separadas: "/" para os médicos e "/admin" para os administradores
const ADMIN_PAGE = /\/admin\/?$/.test(location.pathname);
let session = JSON.parse(localStorage.getItem("session") || "null");
// Cada página só retoma a sessão do seu tipo de usuário
if (session && (session.role === "admin") !== ADMIN_PAGE) { session = null; localStorage.removeItem("session"); }
let catalog = { modules: [] };
let progress = { watched: {}, time: {}, pre: {}, post: {}, forms: {} };
let current = { moduleId: null, lessonId: null, timer: null };
let quizCtx = null;
let formCtx = null;

const views = ["view-login", "view-modules", "view-lessons", "view-admin"];
function show(id) {
  views.forEach((v) => $("#" + v).classList.toggle("hidden", v !== id));
  $("#logout").classList.toggle("hidden", id === "view-login");
  $("#back").classList.toggle("hidden", id !== "view-lessons");
}

async function api(action, data = {}) {
  const res = await fetch("/api", {
    method: "POST",
    headers: { "content-type": "application/json", ...(session ? { authorization: "Bearer " + session.token } : {}) },
    body: JSON.stringify({ action, ...data }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && session) { logout(); throw new Error(body.error || "Sessão expirada"); }
  if (!res.ok) throw new Error(body.error || "Erro inesperado");
  return body;
}

function logout() {
  stopHeartbeat();
  session = null;
  localStorage.removeItem("session");
  show("view-login");
}

// ---------- Login ----------
// Login em duas etapas: primeiro o CRM; o sistema diz o próximo passo e mostra só o primeiro nome
let loginStep = "crm";
$("#form-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  const f = new FormData(e.target);
  const crm = f.get("crm");
  try {
    if (loginStep === "crm") {
      const c = await api("checkCrm", { crm });
      if (c.status === "nao_cadastrado") { $("#login-error").textContent = "CRM não encontrado. Procure a administração."; return; }
      if (c.status === "primeiro_acesso" || c.status === "senha_provisoria") {
        showFirstAccess({ crm, firstName: c.firstName, provisional: c.status === "senha_provisoria" });
        return;
      }
      loginStep = "senha";
      $("#login-pass-wrap").classList.remove("hidden");
      $("#login-pass-wrap input").required = true;
      $("#login-submit").textContent = "Entrar";
      $("#login-error").textContent = `Olá, ${c.firstName}! Digite sua senha.`;
      $("#login-pass-wrap input").focus();
      return;
    }
    const r = await api("login", { crm, password: f.get("password") });
    if (r.setup) {
      showFirstAccess({ crm, firstName: String(r.name || "").split(" ")[0], provisional: true, currentPassword: f.get("password") });
      return;
    }
    session = { token: r.token, role: "user", name: r.name };
    localStorage.setItem("session", JSON.stringify(session));
    await enterUser();
  } catch (err) { $("#login-error").textContent = err.message; }
});

// Alternância entre Entrar e Primeiro acesso
function resetLoginForm(title) {
  loginStep = "crm";
  $("#form-login").reset();
  $("#login-pass-wrap").classList.add("hidden");
  $("#login-pass-wrap input").required = false;
  $("#login-submit").textContent = "Continuar";
  $("#login-error").textContent = "";
  $("#form-login").classList.remove("hidden");
  $("#form-first").classList.add("hidden");
  $("#login-title").textContent = title;
}
// Criar e-mail e senha: vem do primeiro acesso ou de senha provisória do admin
function showFirstAccess({ crm, firstName, provisional, currentPassword } = {}) {
  $("#form-login").classList.add("hidden");
  $("#form-first").classList.remove("hidden");
  $("#login-title").textContent = "Primeiro acesso";
  $("#login-error").textContent = "";
  $("#first-error").textContent = "";
  const ff = $("#form-first");
  ff.crm.value = crm || "";
  ff.currentPassword.value = currentPassword || "";
  $("#first-current-wrap").classList.toggle("hidden", !provisional);
  $("#first-hello").textContent = firstName
    ? `Olá, ${firstName}! ${provisional ? "Crie seu e-mail e uma nova senha para continuar." : "Para o primeiro acesso, crie seu e-mail e sua senha."}`
    : "Crie seu e-mail e sua senha.";
}
$("#show-first").addEventListener("click", () => {
  $("#show-first").classList.remove("ghost");
  $("#show-login").classList.add("ghost");
  resetLoginForm("Primeiro acesso");
});
$("#show-login").addEventListener("click", () => {
  $("#show-login").classList.remove("ghost");
  $("#show-first").classList.add("ghost");
  resetLoginForm("Entrar");
});

$("#form-first").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("#first-error").textContent = "";
  if (f.get("newPassword") !== f.get("confirm")) { $("#first-error").textContent = "As senhas não conferem."; return; }
  try {
    const r = await api("setupAccount", {
      crm: f.get("crm"),
      currentPassword: f.get("currentPassword"),
      email: f.get("email"),
      newPassword: f.get("newPassword"),
    });
    session = { token: r.token, role: "user", name: r.name };
    localStorage.setItem("session", JSON.stringify(session));
    await enterUser();
  } catch (err) { $("#first-error").textContent = err.message; }
});

$("#form-admin").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#admin-error").textContent = "";
  try {
    const f = new FormData(e.target);
    const r = await api("adminLogin", { email: f.get("email") || "", password: f.get("password") });
    session = { token: r.token, role: "admin", email: r.email || "" };
    localStorage.setItem("session", JSON.stringify(session));
    await enterAdmin();
  } catch (err) { $("#admin-error").textContent = err.message; }
});

$("#logout").addEventListener("click", logout);
$("#back").addEventListener("click", () => { stopHeartbeat(); enterUser(); });

// ---------- Aluno: grade de módulos ----------
async function enterUser() {
  $("#welcome").textContent = "Olá, " + (session.name || "médico");
  await loadStudent();
  renderModules();
  show("view-modules");
}

async function loadStudent() {
  const [c, p] = await Promise.all([api("catalog"), api("progress")]);
  catalog = c.catalog;
  progress = p.progress;
}

// Mesmas regras do servidor: pré (site ou Google) antes do vídeo; pós (site ou Google) depois
const isGoogleForm = (l) => l.form?.mode === "google";
const preDoneC = (l) =>
  (!l.preQuiz || !!progress.pre[l.id]) && (!(isGoogleForm(l) && l.form.role === "pre") || !!progress.forms[l.id]);
const postRequiredC = (l) => !!l.quiz || (isGoogleForm(l) && l.form.role === "pos");
const lessonDone = (l) =>
  preDoneC(l) && !!progress.watched[l.id] && (!l.form || !!progress.forms[l.id]) && (!postRequiredC(l) || !!progress.post[l.id]?.passed);


// Status da nota do pós-teste (site ou Forms com nota): aprovado / reprovado / aguardando / pendente
function postStatus(l) {
  const post = progress.post[l.id];
  const formDone = !!progress.forms[l.id];
  if (post?.passed) return { cls: "ok", label: `aprovado (${Math.round(post.bestScore * 100)}%)` };
  if (post?.attempts) {
    const extra = l.quiz ? ` · ${post.attempts}/3 tentativas` : "";
    return { cls: "bad", label: `reprovado (${Math.round(post.bestScore * 100)}%)${extra}` };
  }
  if (isGoogleForm(l) && l.form.role === "pos" && formDone) return { cls: "wait", label: "aguardando nota" };
  return { cls: "", label: "pendente" };
}

const moduleStats = (m) => {
  const done = m.lessons.filter(lessonDone).length;
  return { done, total: m.lessons.length, pct: m.lessons.length ? Math.round((done / m.lessons.length) * 100) : 0 };
};

function renderModules() {
  const grid = $("#module-grid");
  grid.innerHTML = "";
  $("#empty-modules").classList.toggle("hidden", catalog.modules.length > 0);
  const all = catalog.modules.flatMap((m) => m.lessons);
  const doneAll = all.filter(lessonDone).length;
  const pct = all.length ? Math.round((doneAll / all.length) * 100) : 0;
  $("#progress-fill").style.width = pct + "%";
  $("#progress-text").textContent = pct + "% concluído";

  renderMyGrades();
  catalog.modules.forEach((m) => {
    const st = moduleStats(m);
    const card = document.createElement("div");
    card.className = "module-card";
    card.innerHTML = `
      <h2>${esc(m.title)}</h2>
      <p>${esc(m.description)}</p>
      <div class="mini-bar"><div class="mini-fill" style="width:${st.pct}%"></div></div>
      <div class="meta">${st.done} de ${st.total} aulas concluídas · ${st.pct}%</div>
      <div class="actions"><button>${st.done === st.total && st.total ? "Revisar módulo" : "Abrir módulo"}</button></div>`;
    card.querySelector("button").onclick = () => openModule(m.id);
    grid.append(card);
  });
}

// ---------- Aluno: aulas ----------
// A aula só conta tempo quando está aberta (botão "Abrir aula") e a aba está visível.
function openModule(moduleId) {
  stopHeartbeat();
  current.moduleId = moduleId;
  const m = catalog.modules.find((x) => x.id === moduleId);
  $("#module-title").textContent = m.title;
  $("#module-desc").textContent = m.description || "";
  const list = $("#lessons");
  list.innerHTML = "";
  if (!m.lessons.length) list.innerHTML = `<p class="muted">Este módulo ainda não tem aulas.</p>`;
  m.lessons.forEach((l) => {
    const card = document.createElement("div");
    card.className = "card lesson";
    card.innerHTML = `
      <div class="lesson-head">
        <h2>${esc(l.title)}</h2>
        <span class="badge ${lessonDone(l) ? "done" : ""}">${lessonDone(l) ? "Concluída" : "Em andamento"}</span>
      </div>
      <div class="steps" data-steps></div>
      <div class="row-inline" data-actions></div>
      <div data-body class="hidden"></div>`;
    const openBtn = addBtn(card.querySelector("[data-actions]"), "Abrir aula", "ghost", () => toggleLesson(card, l, openBtn));
    list.append(card);
    renderLessonSteps(card, l);
  });
  show("view-lessons");
}

function toggleLesson(card, l, openBtn) {
  const body = card.querySelector("[data-body]");
  const isOpen = !body.classList.contains("hidden");
  stopHeartbeat();
  $$("#lessons [data-body]").forEach((b) => b.classList.add("hidden"));
  $$("#lessons [data-open]").forEach((b) => (b.textContent = "Abrir aula"));
  if (isOpen) return;
  body.classList.remove("hidden");
  openBtn.dataset.open = "1";
  openBtn.textContent = "Fechar aula";
  // O vídeo só aparece depois do pré-teste (quando houver)
  body.innerHTML = preDoneC(l) ? videoHtml(l.videoUrl) : `<p class="muted">Faça o pré-teste antes de assistir a esta aula.</p>`;
  if (preDoneC(l) && !progress.watched[l.id]) startHeartbeat(card, l);
}

// Etapas da aula e trava: cada passo só libera depois do anterior
function renderLessonSteps(card, l) {
  const watched = !!progress.watched[l.id];
  const spent = progress.time[l.id] || 0;
  const required = (l.minWatchMinutes || 0) * 60;
  const pre = progress.pre[l.id];
  const post = progress.post[l.id];
  const formDone = !!progress.forms[l.id];
  const passed = !!post?.passed;
  const role = isGoogleForm(l) ? (l.form.role || "formulario") : null;
  const preOk = preDoneC(l);
  const pct = (r) => Math.round(r.bestScore * 100) + "%";

  // Ordem da aula: pré-teste -> vídeo -> formulário/pós
  const steps = [];
  if (l.preQuiz) steps.push(`<span class="step ${pre ? "ok" : ""}">Pré-teste ${pre ? pct(pre) : "pendente"}</span>`);
  if (role === "pre") steps.push(`<span class="step ${formDone ? "ok" : ""}">Pré-teste (formulário) ${formDone ? (pre ? pct(pre) : "enviado") : "pendente"}</span>`);
  steps.push(`<span class="step ${watched ? "ok" : ""}">Aula ${watched ? "assistida" : `${Math.min(Math.floor(spent / 60), l.minWatchMinutes || 0)}/${l.minWatchMinutes || 0} min`}</span>`);
  if (role === "formulario") steps.push(`<span class="step ${formDone ? "ok" : ""}">Formulário ${formDone ? "enviado" : "pendente"}</span>`);
  if (l.form?.mode === "internal") steps.push(`<span class="step ${formDone ? "ok" : ""}">Formulário ${formDone ? "enviado" : "pendente"}</span>`);
  if (role === "pos") { const st = postStatus(l); steps.push(`<span class="step ${st.cls}">Pós-teste (formulário) ${st.label}</span>`); }
  if (l.quiz) { const st = postStatus(l); steps.push(`<span class="step ${st.cls}">Pós-teste ${st.label}</span>`); }
  card.querySelector("[data-steps]").innerHTML = steps.join("");
  card.querySelector(".badge").className = "badge " + (lessonDone(l) ? "done" : "");
  card.querySelector(".badge").textContent = lessonDone(l) ? "Concluída" : "Em andamento";

  const actions = card.querySelector("[data-actions]");
  actions.innerHTML = "";
  const openBtn = addBtn(actions, card.querySelector("[data-body]").classList.contains("hidden") ? "Abrir aula" : "Fechar aula", "ghost", () => toggleLesson(card, l, openBtn));
  openBtn.dataset.open = "1";

  // Pré-teste do site: antes do vídeo
  if (l.preQuiz && !pre) addBtn(actions, "Fazer pré-teste", "ghost", () => openQuiz(l, "pre"));
  // Formulário do Google como pré-teste: também antes do vídeo
  if (role === "pre" && !formDone) addGoogleFormActions(actions, l);

  if (!watched) {
    if (!preOk) {
      const b = addBtn(actions, "Faça o pré-teste primeiro", "", () => {});
      b.disabled = true;
    } else {
      const remaining = Math.max(0, required - spent);
      const b = addBtn(actions, remaining ? `Aguardando ${Math.ceil(remaining / 60)} min de aula` : "Marcar aula como assistida", "", async () => {
        try {
          const r = await api("markWatched", { lessonId: l.id });
          progress = r.progress;
          stopHeartbeat();
          openModule(current.moduleId); renderModules();
        } catch (err) { alert(err.message); }
      });
      b.disabled = remaining > 0;
    }
  }

  // Formulário depois do vídeo (formulário comum ou pós-teste do Google)
  if (watched && (role === "formulario" || role === "pos") && !formDone) addGoogleFormActions(actions, l);
  if (watched && l.form?.mode === "internal" && !formDone) addBtn(actions, "Preencher formulário", "", () => openForm(l));

  if (l.quiz && watched && (formDone || !l.form) && !passed && (!post || post.attempts < 3))
    addBtn(actions, post ? "Refazer pós-teste" : "Fazer pós-teste", "", () => openQuiz(l, "post"));
}

function addGoogleFormActions(actions, l) {
  const a = document.createElement("a");
  a.href = l.form.url; a.target = "_blank"; a.rel = "noopener";
  a.className = "button-link"; a.textContent = "Abrir formulário";
  actions.append(a);
  addBtn(actions, "Já preenchi o formulário", "", async () => {
    try {
      const r = await api("markFormDone", { lessonId: l.id });
      progress = r.progress; openModule(current.moduleId); renderModules();
    } catch (err) { alert(err.message); }
  });
}

// Heartbeat: a cada 15 s, com a aba visível e a aula aberta, soma tempo no servidor
function startHeartbeat(card, l) {
  stopHeartbeat();
  current.lessonId = l.id;
  let busy = false;   // não deixa duas chamadas se sobreporem (evita perder tempo)
  let fails = 0;
  current.timer = setInterval(async () => {
    if (busy || document.visibilityState !== "visible") return;
    busy = true;
    try {
      const r = await api("heartbeat", { lessonId: l.id, seconds: HEARTBEAT_MS / 1000 });
      progress = r.progress;
      fails = 0;
      setTimeLoss(card, false);
      if (progress.watched[l.id]) { stopHeartbeat(); }
      renderLessonSteps(card, l);
    } catch (err) {
      // conexão ou erro do servidor: avisa depois de 3 falhas seguidas, em vez de ignorar
      if (++fails >= 3) setTimeLoss(card, true, err.message);
    } finally { busy = false; }
  }, HEARTBEAT_MS);
}

function setTimeLoss(card, on, msg) {
  let box = card.querySelector("[data-timeloss]");
  if (!on) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement("p");
    box.dataset.timeloss = "1";
    box.className = "error small";
    card.querySelector("[data-steps]").after(box);
  }
  box.textContent = "Não consegui registrar seu tempo de aula. Verifique a conexão e continue assistindo; ele será contado quando voltar. " + (msg && msg !== "Erro inesperado" ? "(" + msg + ")" : "");
}

function stopHeartbeat() {
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  current.lessonId = null;
}

// Link do Google Drive vira player embutido
function videoHtml(url) {
  if (!url) return `<p class="muted">Vídeo ainda não publicado.</p>`;
  const drive = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([\w-]+)/);
  if (drive) return `<iframe src="https://drive.google.com/file/d/${drive[1]}/preview" allow="autoplay; fullscreen" allowfullscreen></iframe>`;
  return `<video controls preload="metadata" src="${esc(url)}"></video>`;
}

function addBtn(parent, label, cls, onclick) {
  const b = document.createElement("button");
  b.textContent = label;
  if (cls) b.className = cls;
  b.onclick = onclick;
  parent.append(b);
  return b;
}

// ---------- Aluno: testes ----------
function openQuiz(lesson, phase) {
  quizCtx = { lesson, phase, moduleId: current.moduleId };
  const questions = phase === "pre" ? lesson.preQuiz : lesson.quiz;
  $("#quiz-title").textContent = `${phase === "pre" ? "Pré-teste" : "Pós-teste"} · ${lesson.title}`;
  $("#quiz-result").textContent = "";
  $("#quiz-result").className = "result";
  const form = $("#quiz-form");
  form.innerHTML = "";
  questions.forEach((q, i) => {
    const fs = document.createElement("fieldset");
    fs.className = "question";
    fs.innerHTML = `<legend>${i + 1}. ${esc(q.q)}</legend>` +
      q.options.map((o, j) => `<label class="opt"><input type="radio" name="q${i}" value="${j}" required> ${esc(o)}</label>`).join("");
    form.append(fs);
  });
  $("#quiz-modal").classList.remove("hidden");
}

$("#quiz-cancel").addEventListener("click", () => $("#quiz-modal").classList.add("hidden"));

$("#quiz-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { lesson, phase, moduleId } = quizCtx;
  const fd = new FormData(e.target);
  const count = (phase === "pre" ? lesson.preQuiz : lesson.quiz).length;
  const answers = Array.from({ length: count }, (_, i) => Number(fd.get("q" + i)));
  try {
    const r = await api("submitQuiz", { lessonId: lesson.id, phase, answers });
    progress = r.progress;
    const res = $("#quiz-result");
    if (phase === "pre") {
      res.textContent = `Pré-teste registrado: ${r.correct}/${r.total}.`;
    } else {
      res.textContent = r.passed
        ? `Aprovado: ${r.correct}/${r.total} (${Math.round(r.score * 100)}%).`
        : `Não atingiu 90%: ${r.correct}/${r.total} (${Math.round(r.score * 100)}%).`;
      res.className = "result " + (r.passed ? "ok" : "fail");
    }
    setTimeout(() => { $("#quiz-modal").classList.add("hidden"); openModule(moduleId); renderModules(); }, 1500);
  } catch (err) { $("#quiz-result").textContent = err.message; $("#quiz-result").className = "result fail"; }
});

// Formulário criado no site (aluno)
function openForm(lesson) {
  formCtx = { lesson };
  $("#form-modal-title").textContent = lesson.title + " · Formulário";
  $("#form-result").textContent = "";
  const form = $("#form-answers");
  form.innerHTML = "";
  lesson.form.questions.forEach((q, i) => {
    const fs = document.createElement("fieldset");
    fs.className = "question";
    if (q.type === "escolha") {
      fs.innerHTML = `<legend>${i + 1}. ${esc(q.q)}</legend>` +
        q.options.map((o, j) => `<label class="opt"><input type="radio" name="a${i}" value="${j}" required> ${esc(o)}</label>`).join("");
    } else {
      fs.innerHTML = `<legend>${i + 1}. ${esc(q.q)}</legend><textarea name="a${i}" rows="3" required></textarea>`;
    }
    form.append(fs);
  });
  $("#form-modal").classList.remove("hidden");
}

$("#form-cancel").addEventListener("click", () => $("#form-modal").classList.add("hidden"));
$("#form-answers").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { lesson } = formCtx;
  const fd = new FormData(e.target);
  const answers = lesson.form.questions.map((_, i) => (lesson.form.questions[i].type === "escolha" ? fd.get("a" + i) : String(fd.get("a" + i) || "")));
  try {
    const r = await api("submitForm", { lessonId: lesson.id, answers });
    progress = r.progress;
    $("#form-result").textContent = "Formulário enviado. Obrigado.";
    $("#form-result").className = "result ok";
    setTimeout(() => { $("#form-modal").classList.add("hidden"); openModule(current.moduleId); renderModules(); }, 1200);
  } catch (err) { $("#form-result").textContent = err.message; $("#form-result").className = "result fail"; }
});

// ---------- Administrador ----------
async function enterAdmin() {
  await loadAdminCatalog();
  show("view-admin");
  activateTab("tab-modules");
}

async function loadAdminCatalog() {
  const [r, t] = await Promise.all([api("adminCatalog"), api("adminTurmas")]);
  catalog = r.catalog;
  turmasData = t.turmas;
  renderAdminModules();
}


function activateTab(id) {
  $$(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== id));
  $$(".tabs button").forEach((b) => b.classList.toggle("ghost", b.dataset.tab !== id));
  if (id === "tab-report") loadReport();
  if (id === "tab-responses") loadResponses();
  if (id === "tab-users") loadUsers();
  if (id === "tab-admins") loadAdmins();
}

async function loadAdmins() {
  const r = await api("adminListAdmins");
  const ul = $("#admins-list");
  ul.innerHTML = r.admins.map((a) => `<li class="lrow">${esc(a)}
    ${a === session?.email ? "<span class='muted'> (você)</span>" : `<button class="danger" data-rm-admin="${esc(a)}">Remover</button>`}</li>`).join("")
    || "<li class='muted'>Nenhum administrador.</li>";
  ul.querySelectorAll("[data-rm-admin]").forEach((b) => confirmTwice(b, "Confirmar remoção", async () => {
    try { await api("adminRemoveAdmin", { email: b.dataset.rmAdmin }); loadAdmins(); }
    catch (err) { alert(err.message); }
  }));
}
$("#form-add-admin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("adminAddAdmin", { email: f.get("email"), password: f.get("password") });
    $("#admin-add-msg").textContent = "";
    e.target.reset();
    loadAdmins();
  } catch (err) { $("#admin-add-msg").textContent = err.message; $("#admin-add-msg").style.color = "var(--danger)"; }
});
$$(".tabs button").forEach((b) => b.addEventListener("click", () => activateTab(b.dataset.tab)));

// Exclusão em dois cliques: o primeiro clique pede confirmação no próprio botão
function confirmTwice(btn, label, action) {
  const original = btn.textContent;
  btn.onclick = async () => {
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = label;
      setTimeout(() => { btn.dataset.armed = ""; btn.textContent = original; }, 4000);
      return;
    }
    try { await action(); } catch (err) { alert(err.message); }
  };
}

function renderAdminModules() {
  const wrap = $("#admin-modules");
  wrap.innerHTML = "";
  if (!catalog.modules.length) wrap.innerHTML = `<p class="muted">Crie o primeiro módulo acima.</p>`;
  catalog.modules.forEach((m) => {
    const card = document.createElement("div");
    card.className = "module-card";
    card.innerHTML = `
      <h2>${esc(m.title)}</h2>
      <p>${esc(m.description)}</p>
      <div class="meta">${m.lessons.length} aula(s) · Curso: <select data-course-sel>
        <option value="">— sem curso (visível a todos)</option>
        ${turmasData.courses.map((c) => `<option value="${c.id}" ${m.courseId === c.id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}
      </select> ${m.courseId ? `· turmas: ${courseTurmas(m.courseId).map((c) => esc(c.name)).join(", ") || "nenhuma ainda"}` : ""}</div>
      <ul class="lesson-admin">
        ${m.lessons.map((l, i) => `<li>
          <span>${i + 1}. ${esc(l.title)}</span>
          <span class="tags">${l.preQuiz ? "pré" : ""} ${l.form ? "formulário" : ""} ${l.quiz ? "pós" : ""} ${l.minWatchMinutes ? "· " + l.minWatchMinutes + " min" : ""}</span>
          <button class="ghost" data-up="${l.id}" title="Mover para cima" ${i === 0 ? "disabled" : ""}>↑</button>
          <button class="ghost" data-down="${l.id}" title="Mover para baixo" ${i === m.lessons.length - 1 ? "disabled" : ""}>↓</button>
          <button class="ghost" data-edit="${l.id}">editar</button>
          <button class="danger" data-del="${l.id}">excluir</button>
        </li>`).join("")}
      </ul>
      <div class="actions">
        <button data-add>+ Aula</button>
        <button class="ghost" data-edit-mod>Editar módulo</button>
        <button class="danger" data-del-mod>Excluir módulo</button>
      </div>`;
    card.querySelector("[data-add]").onclick = () => openLessonEditor(m.id, null);
    card.querySelector("[data-course-sel]").onchange = async (e) => {
      try {
        const r = await api("adminSaveModule", { id: m.id, title: m.title, description: m.description, courseId: e.target.value });
        catalog = r.catalog; renderAdminModules();
      } catch (err) { alert(err.message); renderAdminModules(); }
    };
    card.querySelector("[data-edit-mod]").onclick = async () => {
      const title = prompt("Título do módulo:", m.title);
      if (title === null) return;
      const description = prompt("Descrição:", m.description || "") ?? m.description;
      const r = await api("adminSaveModule", { id: m.id, title, description });
      catalog = r.catalog; renderAdminModules();
    };
    confirmTwice(card.querySelector("[data-del-mod]"), "Confirmar exclusão do módulo", async () => {
      const r = await api("adminDeleteModule", { id: m.id });
      catalog = r.catalog; renderAdminModules();
    });
    const move = (id, direction) => async () => {
      const r = await api("adminMoveLesson", { moduleId: m.id, lessonId: id, direction });
      catalog = r.catalog; renderAdminModules();
    };
    card.querySelectorAll("[data-up]").forEach((b) => b.onclick = move(b.dataset.up, "up"));
    card.querySelectorAll("[data-down]").forEach((b) => b.onclick = move(b.dataset.down, "down"));
    card.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => openLessonEditor(m.id, m.lessons.find((l) => l.id === b.dataset.edit)));
    card.querySelectorAll("[data-del]").forEach((b) => confirmTwice(b, "Confirmar exclusão", async () => {
      const r = await api("adminDeleteLesson", { moduleId: m.id, lessonId: b.dataset.del });
      catalog = r.catalog; renderAdminModules();
    }));
    wrap.append(card);
  });
}

$("#form-module").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const r = await api("adminSaveModule", { title: f.get("title"), description: f.get("description"), courseId: f.get("courseId") });
    catalog = r.catalog;
    e.target.reset();
    $("#module-msg").textContent = "";
    renderAdminModules();
  } catch (err) { $("#module-msg").textContent = err.message; }
});

// Blocos de perguntas (testes)
let qSeq = 0;
function renderQuestions(box, list) {
  box.innerHTML = "";
  (list?.length ? list : [null]).forEach((q, i) => box.append(questionBlock(i, q)));
}
function readQuestions(box) {
  const quiz = [];
  box.querySelectorAll("fieldset.question").forEach((fs) => {
    const options = Array.from(fs.querySelectorAll("[data-opt]")).map((el) => el.value.trim());
    const checked = fs.querySelector('input[type="radio"]:checked');
    quiz.push({ q: fs.querySelector("[data-q]").value.trim(), options, answer: checked ? Number(checked.value) : -1 });
  });
  return quiz;
}
function questionBlock(i, q) {
  const uid = ++qSeq;
  const fs = document.createElement("fieldset");
  fs.className = "question";
  const opts = Array.from({ length: 4 }, (_, j) => `
    <div class="opt-row">
      <input type="radio" name="correct-${uid}" value="${j}" ${q && q.answer === j ? "checked" : ""} title="Resposta correta">
      <input type="text" data-opt="${j}" value="${esc(q?.options?.[j] ?? "")}" placeholder="Alternativa ${"ABCD"[j]}">
    </div>`).join("");
  fs.innerHTML = `
    <legend>Pergunta ${i + 1}</legend>
    <input type="text" data-q value="${esc(q?.q ?? "")}" placeholder="Texto da pergunta">
    ${opts}
    <div class="row-inline end"><button type="button" class="danger" data-remove>Remover pergunta</button></div>`;
  fs.querySelector("[data-remove]").onclick = () => fs.remove();
  return fs;
}

// Perguntas do formulário do site: resposta livre ou múltipla escolha (com resposta certa e valor, se for teste com nota)
function formOptionRow(uid, text, checked) {
  const row = document.createElement("div");
  row.className = "opt-row";
  row.innerHTML = `
    <input type="radio" name="fc-${uid}" class="quiz-only" title="Resposta correta" ${checked ? "checked" : ""}>
    <input type="text" data-fopt value="${esc(text)}" placeholder="Opção">
    <button type="button" class="ghost" data-rm-opt title="Remover opção">×</button>`;
  row.querySelector("[data-rm-opt]").onclick = () => row.remove();
  return row;
}
function formQuestionBlock(q) {
  const uid = ++qSeq;
  const fs = document.createElement("fieldset");
  fs.className = "question";
  const type = q?.type === "escolha" ? "escolha" : "texto";
  fs.innerHTML = `
    <div class="row-inline">
      <input type="text" data-fq value="${esc(q?.q ?? "")}" placeholder="Pergunta" class="grow">
      <select data-ftype>
        <option value="texto" ${type === "texto" ? "selected" : ""}>Resposta livre</option>
        <option value="escolha" ${type === "escolha" ? "selected" : ""}>Múltipla escolha</option>
      </select>
    </div>
    <div data-escolha class="${type === "escolha" ? "" : "hidden"}">
      <div data-opts></div>
      <button type="button" class="ghost" data-add-opt>+ Opção</button>
      <p class="muted small quiz-only">Marque a bolinha da resposta certa.</p>
    </div>
    <div class="row-inline end">
      <label class="quiz-only">Valor <input type="number" min="0" max="100" step="0.5" data-fpts value="${q?.points ?? 1}" class="pts"></label>
      <button type="button" class="danger" data-remove>Remover</button>
    </div>`;
  const optsBox = fs.querySelector("[data-opts]");
  const list = type === "escolha" && q?.options?.length ? q.options : ["", ""];
  list.forEach((o, j) => optsBox.append(formOptionRow(uid, o, type === "escolha" && q?.answer === j)));
  fs.querySelector("[data-add-opt]").onclick = () => {
    optsBox.append(formOptionRow(uid, "", false));
    applyQuizMode(); // a bolinha da nova opção segue o estado do "teste com nota"
    optsBox.lastElementChild.querySelector("[data-fopt]").focus();
  };
  fs.querySelector("[data-ftype]").onchange = (e) => fs.querySelector("[data-escolha]").classList.toggle("hidden", e.target.value !== "escolha");
  fs.querySelector("[data-remove]").onclick = () => fs.remove();
  return fs;
}
function readFormQuestions() {
  return Array.from($("#form-questions").querySelectorAll("fieldset.question")).map((fs) => {
    const kept = Array.from(fs.querySelectorAll("[data-opts] .opt-row"))
      .map((r) => ({ text: r.querySelector("[data-fopt]").value.trim(), checked: r.querySelector('input[type="radio"]').checked }))
      .filter((o) => o.text);
    return {
      q: fs.querySelector("[data-fq]").value.trim(),
      type: fs.querySelector("[data-ftype]").value,
      options: kept.map((o) => o.text),
      answer: kept.findIndex((o) => o.checked),
      points: fs.querySelector("[data-fpts]").value,
    };
  });
}
function applyQuizMode() {
  const on = $("#form-is-quiz").checked;
  $("#form-questions").querySelectorAll(".quiz-only").forEach((el) => el.classList.toggle("hidden", !on));
}
$("#form-is-quiz").addEventListener("change", applyQuizMode);

function syncFormMode() {
  const mode = $("#form-lesson").formMode.value;
  $("#form-google").classList.toggle("hidden", mode !== "google");
  $("#form-internal").classList.toggle("hidden", mode !== "internal");
  applyTestSlots();
}
$("#form-lesson").formMode.addEventListener("change", syncFormMode);
$("#form-lesson").formRole.addEventListener("change", applyTestSlots);

// Cada posição (antes e depois do vídeo) aceita um teste só: do Google Forms ou do site
function applyTestSlots() {
  const f = $("#form-lesson");
  const google = f.formMode.value === "google";
  const role = google ? f.formRole.value : null;
  const preTaken = role === "pre";
  const postTaken = role === "pos";
  const pre = $("#has-pretest"), post = $("#has-posttest");
  if (preTaken) pre.checked = false;
  if (postTaken) post.checked = false;
  pre.disabled = preTaken;
  post.disabled = postTaken;
  $("#pre-box").classList.toggle("hidden", preTaken || !pre.checked);
  $("#post-box").classList.toggle("hidden", postTaken || !post.checked);
  $("#pre-slot-note").textContent = preTaken ? "Ocupado pelo formulário do Google Forms (pré-teste)." : "Opcional. Mede o conhecimento antes da aula.";
  $("#post-slot-note").textContent = postTaken ? "Ocupado pelo formulário do Google Forms (pós-teste)." : "Opcional. Aprovação com 90% ou mais, até 3 tentativas.";
}

function openLessonEditor(moduleId, lesson) {
  const form = $("#form-lesson");
  form.reset();
  form.moduleId.value = moduleId;
  form.elements.namedItem("lessonId").value = lesson?.id || "";
  form.title.value = lesson?.title || "";
  form.videoUrl.value = lesson?.videoUrl || "";
  form.minutes.value = lesson?.minutes ?? 30;
  form.minWatchMinutes.value = lesson?.minWatchMinutes ?? 0;
  form.formMode.value = lesson?.form?.mode || "none";
  form.formUrl.value = lesson?.form?.mode === "google" ? lesson.form.url : "";
  form.formRole.value = lesson?.form?.role || "formulario";
  syncFormMode();
  const fq = $("#form-questions");
  fq.innerHTML = "";
  $("#form-is-quiz").checked = !!lesson?.form?.quiz;
  (lesson?.form?.mode === "internal" ? lesson.form.questions : [null]).forEach((q) => fq.append(formQuestionBlock(q)));
  applyQuizMode();

  const hasPre = !!lesson?.preQuiz;
  $("#has-pretest").checked = hasPre;
  $("#pre-box").classList.toggle("hidden", !hasPre);
  renderQuestions($("#pre-questions"), lesson?.preQuiz);
  const hasPost = !!lesson?.quiz;
  $("#has-posttest").checked = hasPost;
  $("#post-box").classList.toggle("hidden", !hasPost);
  renderQuestions($("#post-questions"), lesson?.quiz);

  $("#lesson-modal-title").textContent = lesson ? "Editar aula" : "Nova aula";
  $("#lesson-msg").textContent = "";
  $("#lesson-modal").classList.remove("hidden");
}

$("#has-posttest").addEventListener("change", (e) => {
  $("#post-box").classList.toggle("hidden", !e.target.checked);
  if (e.target.checked && !$("#post-questions").children.length) renderQuestions($("#post-questions"), null);
});
$("#has-pretest").addEventListener("change", (e) => {
  $("#pre-box").classList.toggle("hidden", !e.target.checked);
  if (e.target.checked && !$("#pre-questions").children.length) renderQuestions($("#pre-questions"), null);
});
document.querySelectorAll("[data-add-q]").forEach((b) => b.addEventListener("click", () => {
  const box = $(b.dataset.addQ === "pre" ? "#pre-questions" : "#post-questions");
  box.append(questionBlock(box.children.length, null));
}));
$("#add-form-question").addEventListener("click", () => {
  $("#form-questions").append(formQuestionBlock(null));
  applyQuizMode();
});
$("#lesson-cancel").addEventListener("click", () => $("#lesson-modal").classList.add("hidden"));

$("#form-lesson").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const mode = f.formMode.value;
  const hasPreTest = $("#has-pretest").checked;
  const hasPostTest = $("#has-posttest").checked;
  let formPayload = { mode: "none" };
  if (mode === "google") formPayload = { mode: "google", url: f.formUrl.value.trim(), role: f.formRole.value };
  if (mode === "internal") formPayload = { mode: "internal", quiz: $("#form-is-quiz").checked, questions: readFormQuestions() };
  try {
    const r = await api("adminSaveLesson", {
      moduleId: f.moduleId.value,
      id: f.elements.namedItem("lessonId").value || undefined,
      title: f.title.value,
      videoUrl: f.videoUrl.value,
      minutes: f.minutes.value,
      minWatchMinutes: f.minWatchMinutes.value,
      form: formPayload,
      hasPreTest,
      preQuiz: hasPreTest ? readQuestions($("#pre-questions")) : [],
      hasPostTest,
      quiz: hasPostTest ? readQuestions($("#post-questions")) : [],
    });
    catalog = r.catalog;
    $("#lesson-modal").classList.add("hidden");
    renderAdminModules();
  } catch (err) { $("#lesson-msg").textContent = err.message; }
});

// Acompanhamento: tempo, formulário e testes por médico
let reportData = null;
async function loadReport() {
  const r = await api("adminReport");
  reportData = r;
  const tbody = $("#report tbody");
  tbody.innerHTML = "";
  if (!r.users.length) tbody.innerHTML = `<tr><td colspan="3" class="muted">Nenhum médico cadastrado.</td></tr>`;
  r.users.forEach((u) => {
    const tr = document.createElement("tr");
    const lessons = u.lessons.map((l) => `
      <div class="lrow">
        <strong>${esc(l.lesson)}</strong>
        <span class="muted">${esc(l.module)}</span><br>
        Tempo: ${l.watchedMinutes} min${l.requiredMinutes ? ` (mín. ${l.requiredMinutes})` : ""} ·
        ${l.watched ? "aula concluída" : "aula pendente"}${l.watchedAt ? " em " + new Date(l.watchedAt).toLocaleString("pt-BR") : ""}<br>
        Formulário: ${esc(l.form)}${l.formScore ? ` · Nota: ${l.formScore.score}/${l.formScore.max}${l.formScore.pending ? ` (${l.formScore.pending} livre(s) sem nota)` : ""}` : ""} · Pré: ${l.pre !== null ? Math.round(l.pre * 100) + "%" : "—"} ·
        Pós: ${l.postPassed ? `<span class="step ok">aprovado</span>` : l.postAttempts ? `<span class="step bad">reprovado (${l.postAttempts})</span>` : "—"}
        ${(l.formRole === "pre" || l.formRole === "pos") && l.form === "respondido"
          ? ` <button class="ghost" data-score="${esc(u.crm)}|${esc(l.lessonId)}">Lançar nota do formulário</button>` : ""}
      </div>`).join("") || "<span class='muted'>sem aulas</span>";
    tr.innerHTML = `<td>${esc(u.name)}<br><span class="muted">CRM ${esc(u.crm)}</span></td><td>${u.progressPct}%</td><td>${lessons}</td>`;
    tbody.append(tr);
  });
  tbody.onclick = async (e) => {
    const b = e.target.closest("[data-score]");
    if (!b) return;
    const [crm, lessonId] = b.dataset.score.split("|");
    const v = prompt("Porcentagem que o médico tirou no formulário (0 a 100):");
    if (v === null) return;
    try { await api("adminSetExternalScore", { crm, lessonId, score: Number(v) }); loadReport(); }
    catch (err) { alert(err.message); }
  };
}
$("#refresh-report").addEventListener("click", loadReport);

// Respostas dos formulários do site
let responsesData = null;
async function loadResponses() {
  const r = await api("adminResponses");
  responsesData = r;
  const box = $("#responses-list");
  box.innerHTML = "";
  const rows = r.users.flatMap((u) => u.responses.map((x) => ({ ...x, name: u.name, crm: u.crm })));
  if (!rows.length) { box.innerHTML = `<p class="muted">Ainda não há respostas.</p>`; return; }
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  box.innerHTML = rows.map((x) => {
    const items = x.items.map((it, i) => {
      let info = "";
      if (x.quiz && it.type === "escolha")
        info = `<div class="${it.gained ? "ok-text" : "fail-text"}">${it.gained ? "Certa" : "Errada · correta: " + esc(it.correctText)} · ${it.gained}/${it.points}</div>`;
      if (x.quiz && it.type === "texto")
        info = `<div class="grade-row">Nota: <input type="number" min="0" max="${it.points}" step="0.5" data-gi="${i}" value="${it.gained ?? ""}" class="pts"> de ${it.points}</div>`;
      return `<li><strong>${esc(it.q)}</strong><br>${esc(it.answer)}${info}</li>`;
    }).join("");
    const hasFree = x.quiz && x.items.some((it) => it.type === "texto");
    const score = x.score
      ? `<div class="score">Nota: <strong>${x.score.score}</strong> / ${x.score.max}${x.score.pending ? ` · ${x.score.pending} resposta(s) livre(s) sem nota` : ""}</div>`
      : "";
    return `
    <div class="card response" data-resp data-crm="${esc(x.crm)}" data-lesson="${esc(x.lessonId)}">
      <div class="row-inline between"><strong>${esc(x.lesson)}</strong><span class="muted">${new Date(x.at).toLocaleString("pt-BR")}</span></div>
      <div class="muted">${esc(x.name)} · CRM ${esc(x.crm)}</div>
      <ul>${items}</ul>
      ${score}
      ${hasFree ? `<button type="button" class="ghost" data-save-grades>Salvar notas das respostas livres</button>` : ""}
    </div>`;
  }).join("");
}
$("#responses-list").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-save-grades]");
  if (!btn) return;
  const card = btn.closest("[data-resp]");
  const grades = {};
  card.querySelectorAll("[data-gi]").forEach((inp) => { grades[inp.dataset.gi] = inp.value; });
  try {
    await api("adminGradeForm", { crm: card.dataset.crm, lessonId: card.dataset.lesson, grades });
    await loadResponses();
  } catch (err) { alert(err.message); }
});
$("#refresh-responses").addEventListener("click", loadResponses);

// CSV (com ponto e vírgula, para abrir direto no Excel em português)
function downloadCsv(name, rows) {
  const csv = rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(";")).join("\r\n");
  const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
}

$("#export-progress").addEventListener("click", async () => {
  if (!reportData) await loadReport();
  const rows = [["CRM", "Nome", "Módulo", "Aula", "Tempo (min)", "Mín. (min)", "Aula concluída", "Formulário", "Nota formulário", "Máx. formulário", "Pré-teste %", "Pós aprovado", "Tentativas pós"]];
  reportData.users.forEach((u) => u.lessons.forEach((l) => rows.push([
    u.crm, u.name, l.module, l.lesson, l.watchedMinutes, l.requiredMinutes, l.watched ? "sim" : "não",
    l.form, l.formScore?.score ?? "", l.formScore?.max ?? "", l.pre !== null ? Math.round(l.pre * 100) : "", l.postPassed ? "sim" : "não", l.postAttempts,
  ])));
  downloadCsv("progresso-medicos.csv", rows);
});

$("#export-responses").addEventListener("click", async () => {
  if (!responsesData) await loadResponses();
  const rows = [["CRM", "Nome", "Módulo", "Aula", "Data", "Pergunta", "Resposta", "Valor", "Nota"]];
  responsesData.users.forEach((u) => u.responses.forEach((x) => x.items.forEach((it) => rows.push([
    u.crm, u.name, x.module, x.lesson, new Date(x.at).toLocaleString("pt-BR"), it.q, it.answer,
    x.quiz ? it.points : "", x.quiz ? (it.gained ?? "") : "",
  ]))));
  downloadCsv("respostas-formularios.csv", rows);
});

// Cadastro de médico
$("#form-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("adminCreateUser", { crm: f.get("crm"), name: f.get("name") });
    $("#create-msg").textContent = "Médico cadastrado. Ele faz o primeiro acesso com o CRM.";
    $("#create-msg").style.color = "var(--success)";
    e.target.reset();
    loadUsers();
  } catch (err) { $("#create-msg").textContent = err.message; $("#create-msg").style.color = "var(--danger)"; }
});

// Lista de médicos com reset de senha pelo admin (senha provisória CRM#10)
let turmasData = { courses: [], classes: [] };
let usersData = [];

async function loadUsers() {
  const r = await api("adminUsers");
  usersData = r.users;
  turmasData = r.turmas;
  renderTurmas();
  renderUsers();
}

function renderUsers() {
  const tbody = $("#users-table tbody");
  tbody.innerHTML = "";
  if (!usersData.length) tbody.innerHTML = `<tr><td colspan="6" class="muted">Nenhum médico cadastrado.</td></tr>`;
  usersData.forEach((u) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${esc(u.crm)}</td><td>${esc(u.name)}</td><td>${esc(u.email || "—")}</td><td>${esc(u.status)}</td>
      <td>${u.turmas.length ? u.turmas.map(esc).join("<br>") : "<span class='muted'>—</span>"}</td>
      <td><button class="ghost" data-turmas>Turmas</button> <button class="ghost" data-reset>Redefinir senha</button> <button class="danger" data-del-user>Excluir</button></td>`;
    tr.querySelector("[data-turmas]").onclick = () => openTurmaPicker(u, tr);
    confirmTwice(tr.querySelector("[data-del-user]"), "Confirmar exclusão", async () => {
      await api("adminDeleteUser", { crm: u.crm });
      loadUsers();
    });
    confirmTwice(tr.querySelector("[data-reset]"), "Confirmar redefinição", async () => {
      const res = await api("adminResetUser", { crm: u.crm });
      alert(`Senha provisória de ${u.name}: ${res.provisional}\n\nO médico entra com o CRM e essa senha e cria o e-mail e a nova senha.`);
      loadUsers();
    });
    tbody.append(tr);
  });
}

// Escolha de turmas de um médico (checkboxes agrupados por curso)
function openTurmaPicker(u, tr) {
  const next = tr.nextElementSibling;
  if (next && next.dataset.picker) { next.remove(); return; }
  const row = document.createElement("tr");
  row.dataset.picker = "1";
  const boxes = turmasData.classes.map((x) => `<label class="opt"><input type="checkbox" value="${x.id}" ${u.turmaIds.includes(x.id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("")
    || "<span class='muted'>Crie turmas acima.</span>";
  row.innerHTML = `<td colspan="6"><div class="card">${boxes}<div class="row-inline end"><button type="button" data-save-turmas>Salvar turmas</button></div></div></td>`;
  row.querySelector("[data-save-turmas]").onclick = async () => {
    const turmaIds = Array.from(row.querySelectorAll("input[type=checkbox]:checked")).map((i) => i.value);
    try { await api("adminSetUserTurmas", { crm: u.crm, turmaIds }); loadUsers(); }
    catch (err) { alert(err.message); }
  };
  tr.after(row);
}

// Turmas vinculadas a um curso
function courseTurmas(courseId) {
  const c = turmasData.courses.find((x) => x.id === courseId);
  return (c?.turmaIds || []).map((id) => turmasData.classes.find((x) => x.id === id)).filter(Boolean);
}

function renderTurmas() {
  const modSel = $("#module-course");
  if (modSel) modSel.innerHTML = turmasData.courses.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("") || `<option value="">Crie um curso primeiro</option>`;
  const box = $("#turma-list");
  box.innerHTML = `<h3>Turmas</h3>` + (turmasData.classes.map((x) => `<span class="step">${esc(x.name)}
      <button class="ghost" data-members="${x.id}" title="Escolher médicos">médicos</button>
      <button class="danger" data-del-turma="${x.id}" title="Excluir turma">×</button></span>`).join(" ") || "<p class='muted'>Nenhuma turma cadastrada.</p>")
    + `<h3 style="margin-top:14px">Cursos</h3>` + (turmasData.courses.map((c) => {
    const list = courseTurmas(c.id);
    return `<div class="lrow"><strong>${esc(c.name)}</strong>
      <button class="ghost" data-course-turmas="${c.id}">vincular turmas</button>
      <button class="ghost" data-edit-course="${c.id}">editar</button>
      <button class="danger" data-del-course="${c.id}">excluir curso</button><br>
      ${list.map((x) => `<span class="step">${esc(x.name)}</span>`).join(" ") || "<span class='muted'>sem turmas vinculadas</span>"}
    </div>`;
  }).join("") || `<p class="muted">Nenhum curso cadastrado.</p>`);
  box.querySelectorAll("[data-edit-course]").forEach((b) => b.onclick = async () => {
    const c = turmasData.courses.find((x) => x.id === b.dataset.editCourse);
    const name = prompt("Nome do curso:", c.name);
    if (!name) return;
    try { const r = await api("adminSaveCourse", { id: c.id, name }); turmasData = r.turmas; renderTurmas(); renderUsers(); }
    catch (err) { alert(err.message); }
  });
  box.querySelectorAll("[data-course-turmas]").forEach((b) => b.onclick = () => openCourseTurmas(b.dataset.courseTurmas));
  box.querySelectorAll("[data-members]").forEach((b) => b.onclick = () => openTurmaMembers(b.dataset.members));
  box.querySelectorAll("[data-del-course]").forEach((b) => confirmTwice(b, "Confirmar exclusão do curso", async () => {
    try { const r = await api("adminDeleteCourse", { id: b.dataset.delCourse }); turmasData = r.turmas; loadUsers(); }
    catch (err) { alert(err.message); }
  }));
  box.querySelectorAll("[data-del-turma]").forEach((b) => confirmTwice(b, "Confirmar?", async () => {
    const r = await api("adminDeleteTurma", { id: b.dataset.delTurma });
    turmasData = r.turmas; $("#turma-members").innerHTML = ""; $("#course-turmas").innerHTML = ""; loadUsers();
  }));
}

// Escolha das turmas de um curso (uma turma pode estar em vários cursos)
function openCourseTurmas(courseId) {
  const course = turmasData.courses.find((c) => c.id === courseId);
  const box = $("#course-turmas");
  if (!course) { box.innerHTML = ""; return; }
  const linked = new Set(course.turmaIds || []);
  const rows = turmasData.classes.map((x) => `<label class="opt"><input type="checkbox" value="${x.id}" ${linked.has(x.id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("")
    || "<span class='muted'>Crie turmas primeiro.</span>";
  box.innerHTML = `<div class="card">
    <h2>Turmas do curso ${esc(course.name)}</h2>
    <p class="muted small">Marque as turmas que fazem este curso. Os módulos do curso aparecem para os médicos dessas turmas.</p>
    <div class="members-list">${rows}</div>
    <div class="row-inline end"><button type="button" data-save-course-turmas>Salvar</button> <button type="button" class="ghost" data-close-course-turmas>Fechar</button></div>
  </div>`;
  box.querySelector("[data-close-course-turmas]").onclick = () => { box.innerHTML = ""; };
  box.querySelector("[data-save-course-turmas]").onclick = async () => {
    const turmaIds = Array.from(box.querySelectorAll("input:checked")).map((i) => i.value);
    try {
      const r = await api("adminSetCourseTurmas", { id: courseId, turmaIds });
      turmasData = r.turmas; renderTurmas(); openCourseTurmas(courseId); renderAdminModulesSafe();
    } catch (err) { alert(err.message); }
  };
}

function renderAdminModulesSafe() { if (catalog && catalog.modules) renderAdminModules(); }

// Seleção em lote: marca os médicos que entram na turma (desmarcados saem)
function openTurmaMembers(turmaId) {
  const turma = turmasData.classes.find((c) => c.id === turmaId);
  const box = $("#turma-members");
  if (!turma) { box.innerHTML = ""; return; }
  const members = new Set(usersData.filter((u) => u.turmaIds.includes(turmaId)).map((u) => u.crm));
  const rows = usersData.map((u) => `<label class="opt"><input type="checkbox" value="${esc(u.crm)}" ${members.has(u.crm) ? "checked" : ""}> ${esc(u.name)} <span class="muted">CRM ${esc(u.crm)}</span></label>`).join("")
    || "<span class='muted'>Nenhum médico cadastrado.</span>";
  box.innerHTML = `<div class="card">
    <h2>Médicos da turma ${esc(turma.name)}</h2>
    <p class="muted small">Marque os médicos desta turma. Desmarcados saem da turma.</p>
    <div class="row-inline"><button type="button" class="ghost" data-all>Selecionar todos</button> <button type="button" class="ghost" data-none>Limpar</button></div>
    <div class="members-list">${rows}</div>
    <div class="row-inline end"><button type="button" data-save-members>Salvar turma</button> <button type="button" class="ghost" data-close-members>Fechar</button></div>
  </div>`;
  box.querySelector("[data-all]").onclick = () => box.querySelectorAll(".members-list input").forEach((i) => i.checked = true);
  box.querySelector("[data-none]").onclick = () => box.querySelectorAll(".members-list input").forEach((i) => i.checked = false);
  box.querySelector("[data-close-members]").onclick = () => { box.innerHTML = ""; };
  box.querySelector("[data-save-members]").onclick = async () => {
    const crms = Array.from(box.querySelectorAll(".members-list input:checked")).map((i) => i.value);
    try {
      const r = await api("adminSetTurmaMembers", { id: turmaId, crms });
      await loadUsers();
      openTurmaMembers(turmaId);
      alert(`Turma salva: ${r.count} médico(s).`);
    } catch (err) { alert(err.message); }
  };
}

$("#form-course").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { const r = await api("adminSaveCourse", { name: new FormData(e.target).get("name") }); turmasData = r.turmas; e.target.reset(); renderTurmas(); $("#turma-msg").textContent = ""; }
  catch (err) { $("#turma-msg").textContent = err.message; }
});
$("#form-turma").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const r = await api("adminSaveTurma", { name: f.get("name") });
    turmasData = r.turmas; e.target.elements.name.value = ""; renderTurmas(); renderUsers(); $("#turma-msg").textContent = "";
  } catch (err) { $("#turma-msg").textContent = err.message; }
});

// CSV: separador ponto e vírgula, com BOM para o Excel abrir em português
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ";") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const TEMPLATE_HEADER = ["CRM", "Nome", "Turmas"];
$("#download-template").addEventListener("click", () => {
  const course = turmasData.courses.find((c) => c.turmaIds?.length);
  const first = course && turmasData.classes.find((x) => x.id === course.turmaIds[0]);
  const example = course && first ? `${course.name} > ${first.name}` : "Curso > Turma";
  downloadCsv("modelo-medicos.csv", [TEMPLATE_HEADER, ["12345", "Nome do médico", example]]);
});
$("#export-users").addEventListener("click", () => {
  downloadCsv("medicos.csv", [TEMPLATE_HEADER, ...usersData.map((u) => [u.crm, u.name, u.turmas.join(" | ")])]);
});
$("#import-run").addEventListener("click", async () => {
  const file = $("#import-file").files[0];
  const sheetUrl = $("#sheet-url").value.trim();
  const out = $("#import-result");
  if (!file && !sheetUrl) { out.textContent = "Escolha o arquivo CSV ou cole o link da planilha."; return; }
  let text;
  try {
    text = sheetUrl ? (await api("adminImportSheet", { url: sheetUrl })).csv : await file.text();
  } catch (err) { out.textContent = err.message; return; }
  const rows = parseCsv(text);
  const header = rows.shift().map((h) => h.trim().toLowerCase());
  const idx = { crm: header.indexOf("crm"), name: header.indexOf("nome"), turmas: header.indexOf("turmas") };
  if (idx.crm < 0 || idx.name < 0) { out.textContent = "O arquivo precisa das colunas CRM e Nome."; return; }
  const data = rows.map((r) => ({ crm: r[idx.crm], name: r[idx.name], turmas: idx.turmas >= 0 ? r[idx.turmas] : "" }));
  try {
    const r = await api("adminImportUsers", { rows: data });
    const lines = r.results.map((x) => `${x.crm || "—"} · ${x.name || ""}: ${x.status}${x.msg ? " (" + x.msg + ")" : ""}`);
    out.innerHTML = `<strong>${r.created} cadastrado(s).</strong><br>${lines.map(esc).join("<br>")}`;
    loadUsers();
  } catch (err) { out.textContent = err.message; }
});
$("#refresh-users").addEventListener("click", loadUsers);

// ---------- Esqueci a senha / criar nova senha ----------
const LOGIN_PANELS = ["form-login", "form-first", "form-forgot", "form-reset"];
function showLoginPanel(id) {
  if (id === "form-login" && ADMIN_PAGE) id = null; // no /admin só existe o acesso de administrador
  LOGIN_PANELS.forEach((f) => $("#" + f).classList.toggle("hidden", f !== id));
  const recovering = id === "form-forgot" || id === "form-reset";
  $("#show-forgot").classList.toggle("hidden", recovering);
  $(".admin-entry")?.classList.toggle("hidden", recovering || id === "form-first");
  if (!ADMIN_PAGE) $("#show-login").parentElement.classList.toggle("hidden", recovering);
}

$("#show-forgot").addEventListener("click", () => {
  $("#forgot-label").firstChild.textContent = ADMIN_PAGE ? "E-mail do administrador" : "CRM";
  $("#forgot-label input").type = ADMIN_PAGE ? "email" : "text";
  $("#forgot-label input").inputMode = ADMIN_PAGE ? "email" : "numeric";
  $("#forgot-hint").textContent = ADMIN_PAGE
    ? "Informe o e-mail do administrador. Enviaremos um link para criar uma nova senha."
    : "Informe seu CRM. Enviaremos um link para o e-mail cadastrado.";
  $("#forgot-msg").textContent = "";
  showLoginPanel("form-forgot");
});
$("#forgot-back").addEventListener("click", () => showLoginPanel("form-login"));

$("#form-forgot").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = new FormData(e.target).get("id").trim();
  const msg = $("#forgot-msg");
  try {
    const r = await api("requestReset", ADMIN_PAGE ? { kind: "admin", email: id } : { kind: "user", crm: id });
    msg.style.color = "var(--success)";
    msg.textContent = r.message;
  } catch (err) { msg.style.color = "var(--danger)"; msg.textContent = err.message; }
});

$("#form-reset").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const msg = $("#reset-msg");
  if (f.get("newPassword") !== f.get("confirm")) { msg.textContent = "As senhas não conferem."; return; }
  try {
    await api("resetPassword", { token: resetToken, newPassword: f.get("newPassword") });
    resetToken = null;
    history.replaceState(null, "", ADMIN_PAGE ? "/admin" : "/");
    e.target.reset();
    msg.style.color = "var(--success)";
    msg.textContent = "Senha criada. Agora entre com a nova senha.";
    setTimeout(() => showLoginPanel("form-login"), 1500);
  } catch (err) { msg.style.color = "var(--danger)"; msg.textContent = err.message; }
});

// ---------- Início ----------
// Link de redefinição (?reset=...) abre direto a tela de nova senha
const resetParam = new URLSearchParams(location.search).get("reset");
let resetToken = resetParam;
if (resetParam) {
  session = null; localStorage.removeItem("session");
  show("view-login");
  showLoginPanel("form-reset");
}

// Monta a tela de entrada conforme a página
{
  const adminBox = $(".admin-entry");
  if (ADMIN_PAGE) {
    $("#login-title").textContent = "Área do administrador";
    $("#show-login").parentElement.classList.add("hidden");
    $("#form-login").classList.add("hidden");
    $("#form-first").classList.add("hidden");
    adminBox.open = true;
    adminBox.querySelector("summary").remove();
    document.title = "Administração · Corpo Clínico CONSTAT";
  } else {
    adminBox.remove();
  }
}
if (resetParam) {
  // tela de nova senha já aberta acima
} else if (session?.token) {
  (session.role === "admin" ? enterAdmin() : enterUser()).catch(() => logout());
} else {
  show("view-login");
}

// Minhas notas: todas as aulas com pós-teste (site ou Forms com nota)
function renderMyGrades() {
  let box = $("#my-grades");
  if (!box) {
    box = document.createElement("div");
    box.id = "my-grades";
    box.className = "card";
    $("#module-grid").after(box);
  }
  const rows = catalog.modules.flatMap((m) => m.lessons.filter((l) => l.quiz || (isGoogleForm(l) && l.form.role === "pos"))
    .map((l) => ({ module: m.title, lesson: l.title, st: postStatus(l) })));
  if (!rows.length) { box.innerHTML = ""; box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `<h2>Minhas notas</h2>` + rows.map((r) =>
    `<div class="grade-row"><span><strong>${esc(r.lesson)}</strong> <span class="muted">${esc(r.module)}</span></span>
     <span class="step ${r.st.cls}">${esc(r.st.label)}</span></div>`).join("");
}
