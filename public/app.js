const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let session = JSON.parse(sessionStorage.getItem("session") || "null");
let catalog = { modules: [] };
let current = { moduleId: null };      // aluno: módulo aberto
let quizCtx = null;                     // aluno: aula + fase do teste
let editingModuleId = null;             // admin: módulo cuja aula está sendo editada
const OPTIONS_PER_QUESTION = 4;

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
$("#back").addEventListener("click", () => enterUser());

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
let progress = { watched: {}, pre: {}, post: {} };

const lessonDone = (l) => !!progress.watched[l.id] && (!l.quiz || !!progress.post[l.id]?.passed);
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

function openModule(moduleId) {
  current.moduleId = moduleId;
  const m = catalog.modules.find((x) => x.id === moduleId);
  $("#module-title").textContent = m.title;
  $("#module-desc").textContent = m.description || "";
  const list = $("#lessons");
  list.innerHTML = "";
  if (!m.lessons.length) list.innerHTML = `<p class="muted">Este módulo ainda não tem aulas.</p>`;

  m.lessons.forEach((l) => {
    const watched = !!progress.watched[l.id];
    const pre = progress.pre[l.id];
    const post = progress.post[l.id];
    const passed = !!post?.passed;
    const done = watched && (!l.quiz || passed);
    const card = document.createElement("div");
    card.className = "card lesson";
    card.innerHTML = `
      <div class="lesson-head">
        <h2>${esc(l.title)}</h2>
        <span class="badge ${done ? "done" : ""}">${done ? "Concluída" : "Em andamento"}</span>
      </div>
      <div class="steps">
        <span class="step ${watched ? "ok" : ""}">1. Aula ${watched ? "assistida" : "pendente"}${l.minutes ? " · " + l.minutes + " min" : ""}</span>
        ${l.preQuiz ? `<span class="step ${pre ? "ok" : ""}">2. Pré-teste ${pre ? Math.round(pre.bestScore * 100) + "%" : "pendente"}</span>` : ""}
        ${l.quiz ? `<span class="step ${passed ? "ok" : ""}">3. Pós-teste ${passed ? "aprovado" : post ? `${post.attempts}/3 tentativas` : "pendente"}</span>` : ""}
      </div>
      ${videoHtml(l.videoUrl)}
      <div class="row-inline"></div>`;
    const actions = card.querySelector(".row-inline");

    if (!watched) addBtn(actions, "Marcar aula como assistida", "", async () => {
      const r = await api("markWatched", { lessonId: l.id });
      progress = r.progress; openModule(moduleId); renderModules();
    });
    if (!pre && l.preQuiz) addBtn(actions, "Fazer pré-teste", "ghost", () => openQuiz(l, "pre"));
    if (l.quiz && !passed && watched && (!post || post.attempts < 3))
      addBtn(actions, post ? "Refazer pós-teste" : "Fazer pós-teste", "", () => openQuiz(l, "post"));
    list.append(card);
  });
  show("view-lessons");
}

// Aceita link do Google Drive (ou Meet gravado no Drive) e converte para player embutido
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
}

// ---------- Aluno: teste ----------
function openQuiz(lesson, phase) {
  quizCtx = { lesson, phase, moduleId: current.moduleId };
  $("#quiz-title").textContent = `${phase === "pre" ? "Pré-teste" : "Pós-teste"} · ${lesson.title}`;
  $("#quiz-result").textContent = "";
  $("#quiz-result").className = "result";
  const form = $("#quiz-form");
  form.innerHTML = "";
  const questions = phase === "pre" ? lesson.preQuiz : lesson.quiz;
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
      <ul style="margin:0;padding-left:18px;font-size:.9rem">
        ${m.lessons.map((l, i) => `<li>${i + 1}. ${esc(l.title)}
          <button class="ghost" data-up="${l.id}" title="Mover para cima" ${i === 0 ? "disabled" : ""} style="padding:2px 8px;font-size:.8rem">↑</button>
          <button class="ghost" data-down="${l.id}" title="Mover para baixo" ${i === m.lessons.length - 1 ? "disabled" : ""} style="padding:2px 8px;font-size:.8rem">↓</button>
          <button class="ghost" data-edit="${l.id}" style="padding:2px 8px;font-size:.8rem">editar</button>
          <button class="danger" data-del="${l.id}" style="padding:2px 8px;font-size:.8rem">excluir</button></li>`).join("")}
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
    card.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => {
      openLessonEditor(m.id, m.lessons.find((l) => l.id === b.dataset.edit));
    });
    const move = (id, direction) => async () => {
      const r = await api("adminMoveLesson", { moduleId: m.id, lessonId: id, direction });
      catalog = r.catalog; renderAdminModules();
    };
    card.querySelectorAll("[data-up]").forEach((b) => b.onclick = move(b.dataset.up, "up"));
    card.querySelectorAll("[data-down]").forEach((b) => b.onclick = move(b.dataset.down, "down"));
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

// Editor de aula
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
  const uid = ++qSeq; // nome único do grupo de rádio, mesmo após remover perguntas
  const fs = document.createElement("fieldset");
  fs.className = "question";
  const opts = Array.from({ length: OPTIONS_PER_QUESTION }, (_, j) => {
    const text = q?.options?.[j] ?? "";
    const checked = q && q.answer === j ? "checked" : "";
    return `<div class="opt-row">
      <input type="radio" name="correct-${uid}" value="${j}" ${checked} title="Resposta correta">
      <input type="text" data-opt="${j}" value="${esc(text)}" placeholder="Alternativa ${"ABCD"[j]}">
    </div>`;
  }).join("");
  fs.innerHTML = `
    <legend>Pergunta ${i + 1}</legend>
    <input type="text" data-q value="${esc(q?.q ?? "")}" placeholder="Texto da pergunta">
    ${opts}
    <div class="row-inline end"><button type="button" class="danger" data-remove>Remover pergunta</button></div>`;
  fs.querySelector("[data-remove]").onclick = () => fs.remove();
  return fs;
}

function openLessonEditor(moduleId, lesson) {
  editingModuleId = moduleId;
  const form = $("#form-lesson");
  form.reset();
  form.moduleId.value = moduleId;
  form.elements.namedItem("lessonId").value = lesson?.id || "";
  form.title.value = lesson?.title || "";
  form.videoUrl.value = lesson?.videoUrl || "";
  form.minutes.value = lesson?.minutes ?? 30;
  $("#lesson-modal-title").textContent = lesson ? "Editar aula" : "Nova aula";
  $("#lesson-msg").textContent = "";
  const hasPre = !!lesson?.preQuiz;
  $("#has-pretest").checked = hasPre;
  $("#pre-box").classList.toggle("hidden", !hasPre);
  const hasPost = !!lesson?.quiz;
  $("#has-posttest").checked = hasPost;
  $("#post-box").classList.toggle("hidden", !hasPost);
  renderQuestions($("#pre-questions"), lesson?.preQuiz);
  renderQuestions($("#post-questions"), lesson?.quiz);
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
$("#lesson-cancel").addEventListener("click", () => $("#lesson-modal").classList.add("hidden"));

$("#form-lesson").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const hasPreTest = $("#has-pretest").checked;
  try {
    const r = await api("adminSaveLesson", {
      moduleId: f.moduleId.value,
      id: f.elements.namedItem("lessonId").value || undefined,
      title: f.title.value,
      videoUrl: f.videoUrl.value,
      minutes: f.minutes.value,
      hasPreTest,
      preQuiz: hasPreTest ? readQuestions($("#pre-questions")) : [],
      hasPostTest: $("#has-posttest").checked,
      quiz: $("#has-posttest").checked ? readQuestions($("#post-questions")) : [],
    });
    catalog = r.catalog;
    $("#lesson-modal").classList.add("hidden");
    renderAdminModules();
  } catch (err) { $("#lesson-msg").textContent = err.message; }
});

// Acompanhamento
async function loadReport() {
  const r = await api("adminReport");
  const tbody = $("#report tbody");
  tbody.innerHTML = "";
  if (!r.users.length) tbody.innerHTML = `<tr><td colspan="3" class="muted">Nenhum médico cadastrado.</td></tr>`;
  r.users.forEach((u) => {
    const tr = document.createElement("tr");
    const lessons = u.lessons.map((l) =>
      `${l.watched ? "✔" : "—"} ${esc(l.lesson)} · pré ${l.pre !== null ? Math.round(l.pre * 100) + "%" : "—"} · pós ${l.postPassed ? "aprovado" : l.postAttempts ? `reprovado (${l.postAttempts})` : "—"}`
    ).join("<br>") || "<span class='muted'>sem aulas</span>";
    tr.innerHTML = `<td>${esc(u.name)}<br><span class="muted">CRM ${esc(u.crm)}</span></td><td>${u.progressPct}%</td><td>${lessons}</td>`;
    tbody.append(tr);
  });
}
$("#refresh-report").addEventListener("click", loadReport);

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
