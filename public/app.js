const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const HEARTBEAT_MS = 15000;

let session = JSON.parse(sessionStorage.getItem("session") || "null");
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
  sessionStorage.removeItem("session");
  show("view-login");
}

// ---------- Login ----------
$("#form-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  const f = new FormData(e.target);
  try {
    const r = await api("login", { crm: f.get("crm"), password: f.get("password") });
    session = { token: r.token, role: "user", name: r.name };
    sessionStorage.setItem("session", JSON.stringify(session));
    await enterUser();
  } catch (err) { $("#login-error").textContent = err.message; }
});

$("#form-admin").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#admin-error").textContent = "";
  try {
    const r = await api("adminLogin", { password: new FormData(e.target).get("password") });
    session = { token: r.token, role: "admin" };
    sessionStorage.setItem("session", JSON.stringify(session));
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

const lessonDone = (l) =>
  !!progress.watched[l.id] && (!l.form || !!progress.forms[l.id]) && (!l.quiz || !!progress.post[l.id]?.passed);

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
  if (!body.dataset.ready) { body.dataset.ready = "1"; body.innerHTML = videoHtml(l.videoUrl); }
  if (!progress.watched[l.id]) startHeartbeat(card, l);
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

  const steps = [];
  if (l.preQuiz) steps.push(`<span class="step ${pre ? "ok" : ""}">Pré-teste ${pre ? Math.round(pre.bestScore * 100) + "%" : "pendente"}</span>`);
  steps.push(`<span class="step ${watched ? "ok" : ""}">Aula ${watched ? "assistida" : `${Math.min(Math.floor(spent / 60), l.minWatchMinutes || 0)}/${l.minWatchMinutes || 0} min`}</span>`);
  if (l.form) steps.push(`<span class="step ${formDone ? "ok" : ""}">Formulário ${formDone ? "enviado" : "pendente"}</span>`);
  if (l.quiz) steps.push(`<span class="step ${passed ? "ok" : ""}">Pós-teste ${passed ? "aprovado" : post ? `${post.attempts}/3 tentativas` : "pendente"}</span>`);
  card.querySelector("[data-steps]").innerHTML = steps.join("");
  card.querySelector(".badge").className = "badge " + (lessonDone(l) ? "done" : "");
  card.querySelector(".badge").textContent = lessonDone(l) ? "Concluída" : "Em andamento";

  const actions = card.querySelector("[data-actions]");
  actions.innerHTML = "";
  const openBtn = addBtn(actions, card.querySelector("[data-body]").classList.contains("hidden") ? "Abrir aula" : "Fechar aula", "ghost", () => toggleLesson(card, l, openBtn));
  openBtn.dataset.open = "1";

  if (l.preQuiz && !pre) addBtn(actions, "Fazer pré-teste", "ghost", () => openQuiz(l, "pre"));

  if (!watched) {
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

  if (watched && l.form && !formDone) {
    if (l.form.mode === "internal") addBtn(actions, "Preencher formulário", "", () => openForm(l));
    else {
      const a = document.createElement("a");
      a.href = l.form.url; a.target = "_blank"; a.rel = "noopener";
      a.className = "button-link"; a.textContent = "Abrir formulário";
      actions.append(a);
      addBtn(actions, "Já preenchi o formulário", "", async () => {
        const r = await api("markFormDone", { lessonId: l.id });
        progress = r.progress; openModule(current.moduleId); renderModules();
      });
    }
  }

  if (l.quiz && watched && (formDone || !l.form) && !passed && (!post || post.attempts < 3))
    addBtn(actions, post ? "Refazer pós-teste" : "Fazer pós-teste", "", () => openQuiz(l, "post"));
}

// Heartbeat: a cada 15 s, com a aba visível e a aula aberta, soma tempo no servidor
function startHeartbeat(card, l) {
  stopHeartbeat();
  current.lessonId = l.id;
  current.timer = setInterval(async () => {
    if (document.visibilityState !== "visible") return;
    try {
      const r = await api("heartbeat", { lessonId: l.id, seconds: HEARTBEAT_MS / 1000 });
      progress = r.progress;
      if (progress.watched[l.id]) { stopHeartbeat(); }
      renderLessonSteps(card, l);
    } catch (_) { /* rede ou sessão: tenta de novo no próximo ciclo */ }
  }, HEARTBEAT_MS);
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
  const r = await api("adminCatalog");
  catalog = r.catalog;
  renderAdminModules();
}

function activateTab(id) {
  $$(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== id));
  $$(".tabs button").forEach((b) => b.classList.toggle("ghost", b.dataset.tab !== id));
  if (id === "tab-report") loadReport();
  if (id === "tab-responses") loadResponses();
}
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
      <div class="meta">${m.lessons.length} aula(s)</div>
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
    const r = await api("adminSaveModule", { title: f.get("title"), description: f.get("description") });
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

// Perguntas do formulário do site (texto ou escolha)
function formQuestionBlock(q) {
  const fs = document.createElement("fieldset");
  fs.className = "question";
  const type = q?.type === "escolha" ? "escolha" : "texto";
  fs.innerHTML = `
    <div class="row-inline">
      <input type="text" data-fq value="${esc(q?.q ?? "")}" placeholder="Pergunta" class="grow">
      <select data-ftype>
        <option value="texto" ${type === "texto" ? "selected" : ""}>Resposta livre</option>
        <option value="escolha" ${type === "escolha" ? "selected" : ""}>Escolha única</option>
      </select>
    </div>
    <input type="text" data-fopts value="${esc((q?.options || []).join(" | "))}" placeholder="Opções separadas por | (só para escolha única)" class="${type === "escolha" ? "" : "hidden"}">
    <div class="row-inline end"><button type="button" class="danger" data-remove>Remover</button></div>`;
  fs.querySelector("[data-ftype]").onchange = (e) => fs.querySelector("[data-fopts]").classList.toggle("hidden", e.target.value !== "escolha");
  fs.querySelector("[data-remove]").onclick = () => fs.remove();
  return fs;
}
function readFormQuestions() {
  return Array.from($("#form-questions").querySelectorAll("fieldset.question")).map((fs) => ({
    q: fs.querySelector("[data-fq]").value.trim(),
    type: fs.querySelector("[data-ftype]").value,
    options: fs.querySelector("[data-fopts]").value,
  }));
}

function syncFormMode() {
  const mode = $("#form-lesson").formMode.value;
  $("#form-google").classList.toggle("hidden", mode !== "google");
  $("#form-internal").classList.toggle("hidden", mode !== "internal");
}
$("#form-lesson").formMode.addEventListener("change", syncFormMode);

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
  syncFormMode();
  const fq = $("#form-questions");
  fq.innerHTML = "";
  (lesson?.form?.mode === "internal" ? lesson.form.questions : [null]).forEach((q) => fq.append(formQuestionBlock(q)));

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
$("#add-form-question").addEventListener("click", () => $("#form-questions").append(formQuestionBlock(null)));
$("#lesson-cancel").addEventListener("click", () => $("#lesson-modal").classList.add("hidden"));

$("#form-lesson").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const mode = f.formMode.value;
  const hasPreTest = $("#has-pretest").checked;
  const hasPostTest = $("#has-posttest").checked;
  let formPayload = { mode: "none" };
  if (mode === "google") formPayload = { mode: "google", url: f.formUrl.value.trim() };
  if (mode === "internal") formPayload = { mode: "internal", questions: readFormQuestions() };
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
        Formulário: ${esc(l.form)} · Pré: ${l.pre !== null ? Math.round(l.pre * 100) + "%" : "—"} ·
        Pós: ${l.postPassed ? "aprovado" : l.postAttempts ? `reprovado (${l.postAttempts})` : "—"}
      </div>`).join("") || "<span class='muted'>sem aulas</span>";
    tr.innerHTML = `<td>${esc(u.name)}<br><span class="muted">CRM ${esc(u.crm)}</span></td><td>${u.progressPct}%</td><td>${lessons}</td>`;
    tbody.append(tr);
  });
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
  box.innerHTML = rows.map((x) => `
    <div class="card response">
      <div class="row-inline between"><strong>${esc(x.lesson)}</strong><span class="muted">${new Date(x.at).toLocaleString("pt-BR")}</span></div>
      <div class="muted">${esc(x.name)} · CRM ${esc(x.crm)}</div>
      <ul>${x.questions.map((q, i) => `<li><strong>${esc(q)}</strong><br>${esc(x.answers[i] ?? "")}</li>`).join("")}</ul>
    </div>`).join("");
}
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
  const rows = [["CRM", "Nome", "Módulo", "Aula", "Tempo (min)", "Mín. (min)", "Aula concluída", "Formulário", "Pré-teste %", "Pós aprovado", "Tentativas pós"]];
  reportData.users.forEach((u) => u.lessons.forEach((l) => rows.push([
    u.crm, u.name, l.module, l.lesson, l.watchedMinutes, l.requiredMinutes, l.watched ? "sim" : "não",
    l.form, l.pre !== null ? Math.round(l.pre * 100) : "", l.postPassed ? "sim" : "não", l.postAttempts,
  ])));
  downloadCsv("progresso-medicos.csv", rows);
});

$("#export-responses").addEventListener("click", async () => {
  if (!responsesData) await loadResponses();
  const rows = [["CRM", "Nome", "Módulo", "Aula", "Data", "Pergunta", "Resposta"]];
  responsesData.users.forEach((u) => u.responses.forEach((x) => x.questions.forEach((q, i) => rows.push([
    u.crm, u.name, x.module, x.lesson, new Date(x.at).toLocaleString("pt-BR"), q, x.answers[i] ?? "",
  ]))));
  downloadCsv("respostas-formularios.csv", rows);
});

// Cadastro de médico
$("#form-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("adminCreateUser", { crm: f.get("crm"), name: f.get("name"), password: f.get("password") });
    $("#create-msg").textContent = "Médico cadastrado.";
    $("#create-msg").style.color = "var(--success)";
    e.target.reset();
  } catch (err) { $("#create-msg").textContent = err.message; $("#create-msg").style.color = "var(--danger)"; }
});

// ---------- Início ----------
if (session?.token) {
  (session.role === "admin" ? enterAdmin() : enterUser()).catch(() => logout());
} else {
  show("view-login");
}
