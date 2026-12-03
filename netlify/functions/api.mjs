import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

const SECRET = process.env.SESSION_SECRET || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const PASS_SCORE = 0.9;
const MAX_POST_ATTEMPTS = 3;
const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const MAX_HEARTBEAT_SECONDS = 30; // cada chamada conta no máximo 30 s de permanência

// consistency "strong": leituras logo após uma gravação refletem a mudança
const store = () => getStore({ name: "safeacademy", consistency: "strong" });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ---------- Senhas e sessão ----------
const tokenHash = (t) => crypto.createHash("sha256").update(t).digest("hex");

// E-mail pelo Brevo (variáveis BREVO_API_KEY e MAIL_FROM no Netlify, ex.: "Nome <email@verificado>")
const sendMail = async (to, subject, htmlContent) => {
  const key = process.env.BREVO_API_KEY;
  if (!key) throw new Error("O envio de e-mail ainda não está configurado. Avise a administração.");
  const from = process.env.MAIL_FROM || "";
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const sender = m ? { name: m[1] || "Academy CONSTAT", email: m[2] } : { name: "Academy CONSTAT", email: from };
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": key, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender, to: [{ email: to }], subject, htmlContent }),
  });
  if (!res.ok) throw new Error("Não consegui enviar o e-mail agora. Tente de novo em instantes. [debug " + res.status + ": " + (await res.text()).slice(0, 300) + "]");
};

const hashPassword = (pw, salt = crypto.randomBytes(16).toString("hex")) =>
  `${salt}:${crypto.pbkdf2Sync(pw, salt, 100000, 32, "sha256").toString("hex")}`;

const checkPassword = (pw, stored) => {
  const [salt, hash] = stored.split(":");
  const h = crypto.pbkdf2Sync(pw, salt, 100000, 32, "sha256").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
};

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const sign = (payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
};

const verify = (token) => {
  if (!token || !SECRET) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const exp = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  const p = JSON.parse(Buffer.from(body, "base64url").toString());
  return p.exp > Date.now() ? p : null;
};

const normalizeCrm = (crm) => String(crm || "").replace(/\D/g, "");

// ---------- Catálogo (módulos e aulas) ----------
const EMPTY_CATALOG = { modules: [] };
const getCatalog = async (s) => (await s.get("catalog", { type: "json" })) || EMPTY_CATALOG;
const saveCatalog = (s, c) => s.setJSON("catalog", c);
const allLessons = (c) => c.modules.flatMap((m) => m.lessons.map((l) => ({ ...l, moduleId: m.id, moduleTitle: m.title })));
const findLesson = (c, id) => allLessons(c).find((l) => l.id === id);

const emptyProgress = () => ({ watched: {}, time: {}, pre: {}, post: {}, forms: {} });

// Cursos e turmas: cada turma pertence a um curso; o médico pode estar em várias turmas
const EMPTY_TURMAS = { courses: [], classes: [] };
// Turma e curso são muitos-para-muitos: cada curso guarda seus turmaIds.
// Dados antigos (turma com courseId) são convertidos ao ler.
const getTurmas = async (s) => {
  const t = (await s.get("turmas", { type: "json" })) || structuredClone(EMPTY_TURMAS);
  t.courses.forEach((c) => { c.turmaIds ||= []; });
  t.classes.forEach((cl) => {
    if (!cl.courseId) return;
    const c = t.courses.find((x) => x.id === cl.courseId);
    if (c && !c.turmaIds.includes(cl.id)) c.turmaIds.push(cl.id);
    delete cl.courseId;
  });
  return t;
};
const saveTurmas = (s, t) => s.setJSON("turmas", t);
const norm = (x) => String(x ?? "").trim().toLowerCase();
// Ao apagar curso/turma, tira a turma dos médicos que a tinham
const removeTurmasFromUsers = async (s, ids) => {
  if (!ids.length) return;
  const { blobs } = await s.list({ prefix: "users/" });
  for (const b of blobs) {
    const u = await s.get(b.key, { type: "json" });
    if (u?.turmaIds?.some((id) => ids.includes(id)))
      await s.setJSON(b.key, { ...u, turmaIds: u.turmaIds.filter((id) => !ids.includes(id)) });
  }
};
// Controle por turma: médico sem turmaIds (cadastro anterior) vê tudo;
// módulo sem turmas liberadas é aberto a todos
// Módulo de um curso: visível para quem está em alguma turma desse curso (a turma é a "sala")
// Módulo sem curso: regra antiga (turmaIds do módulo, ou aberto a todos)
const canSeeModule = (u, m, t) => {
  if (!u || !u.turmaIds) return true;
  if (m.courseId) {
    const course = t.courses.find((c) => c.id === m.courseId);
    return !!course && u.turmaIds.some((id) => course.turmaIds.includes(id));
  }
  if (!(m.turmaIds?.length)) return true;
  return m.turmaIds.some((id) => u.turmaIds.includes(id));
};

const studentLesson = async (s, auth, lessonId) => {
  const c = await getCatalog(s);
  const lesson = findLesson(c, lessonId);
  if (!lesson || auth.role !== "user") return lesson;
  const u = await s.get(`users/${auth.sub}`, { type: "json" });
  const mod = c.modules.find((m) => m.lessons.some((l) => l.id === lessonId));
  return mod && canSeeModule(u, mod, await getTurmas(s)) ? lesson : null;
};

const turmaLabel = (t, id) => t.classes.find((x) => x.id === id)?.name || null;

// Papel do formulário do Google: "formulario" (depois do vídeo, sem nota), "pre" (antes do vídeo) ou "pos" (depois, com nota 90%)
const isGoogleForm = (l) => l.form?.mode === "google";
const preRequired = (l) => !!l.preQuiz || (isGoogleForm(l) && l.form.role === "pre");
const preDone = (p, l) =>
  (!l.preQuiz || !!p.pre[l.id]) && (!(isGoogleForm(l) && l.form.role === "pre") || !!p.forms[l.id]);
const postRequired = (l) => !!l.quiz || (isGoogleForm(l) && l.form.role === "pos");
const postDone = (p, l) => !!p.post[l.id]?.passed;

// Aula concluída: pré (se houver), assistida, formulário (se houver), pós (se houver)
const lessonDone = (p, l) =>
  preDone(p, l) &&
  !!p.watched[l.id] &&
  (!l.form || !!p.forms[l.id]) &&
  (!postRequired(l) || postDone(p, l));

// Versão para o aluno: sem gabarito
const studentCatalog = (c) => ({
  modules: c.modules.map((m) => ({
    id: m.id,
    title: m.title,
    description: m.description,
    lessons: m.lessons.map((l) => ({
      id: l.id,
      title: l.title,
      minutes: l.minutes,
      videoUrl: l.videoUrl,
      minWatchMinutes: l.minWatchMinutes || 0,
      form: l.form
        ? l.form.mode === "google"
          ? { mode: "google", url: l.form.url, role: l.form.role || "formulario" }
          : { mode: "internal", questions: l.form.questions.map((q) => ({ q: q.q, type: q.type, options: q.options })) }
        : null,
      preQuiz: l.preQuiz ? l.preQuiz.map((q) => ({ q: q.q, options: q.options })) : null,
      quiz: l.quiz ? l.quiz.map((q) => ({ q: q.q, options: q.options })) : null,
    })),
  })),
});

// ---------- Validação ----------
const cleanQuestions = (list, label) => {
  const quiz = (list || []).map((q) => ({
    q: String(q.q || "").trim(),
    options: (q.options || []).map((o) => String(o).trim()),
    answer: Number(q.answer),
  }));
  if (!quiz.length) throw new Error(`${label}: adicione pelo menos uma pergunta.`);
  quiz.forEach((q, i) => {
    if (!q.q) throw new Error(`${label}, pergunta ${i + 1}: texto vazio.`);
    if (q.options.length < 2 || q.options.some((o) => !o)) throw new Error(`${label}, pergunta ${i + 1}: preencha todas as alternativas.`);
    if (!(q.answer >= 0 && q.answer < q.options.length)) throw new Error(`${label}, pergunta ${i + 1}: marque a resposta correta.`);
  });
  return quiz;
};

// Formulário da aula: "none", "google" (link do Google Forms) ou "internal" (criado no site)
const cleanForm = (f) => {
  if (!f || !f.mode || f.mode === "none") return null;
  if (f.mode === "google") {
    const url = String(f.url || "").trim();
    if (!/^https:\/\/(docs\.google\.com\/forms\/|forms\.gle\/)/.test(url))
      throw new Error("O link precisa ser de um Google Forms (docs.google.com/forms/... ou forms.gle/...).");
    const role = ["pre", "pos"].includes(f.role) ? f.role : "formulario";
    return { mode: "google", url, role };
  }
  const quiz = !!f.quiz; // "Fazer como teste com nota", igual ao Google Forms
  const questions = (f.questions || []).map((q) => {
    const type = q.type === "escolha" ? "escolha" : "texto";
    const options = type === "escolha"
      ? (Array.isArray(q.options) ? q.options : String(q.options || "").split("|")).map((o) => String(o).trim()).filter(Boolean)
      : [];
    const points = q.points === "" || q.points == null ? 1 : Math.max(0, Math.min(100, Number(q.points) || 0));
    return {
      q: String(q.q || "").trim(),
      type,
      options,
      answer: quiz && type === "escolha" ? Number(q.answer) : -1,
      points: quiz ? points : 0,
    };
  });
  if (!questions.length) throw new Error("O formulário precisa de pelo menos uma pergunta.");
  questions.forEach((q, i) => {
    if (!q.q) throw new Error(`Formulário, pergunta ${i + 1}: texto vazio.`);
    if (q.type === "escolha" && q.options.length < 2)
      throw new Error(`Formulário, pergunta ${i + 1}: informe pelo menos 2 opções.`);
    if (quiz && q.type === "escolha" && !(q.answer >= 0 && q.answer < q.options.length))
      throw new Error(`Formulário, pergunta ${i + 1}: marque a resposta correta.`);
  });
  return { mode: "internal", quiz, questions };
};

// Nota automática (múltipla escolha) + manual (resposta livre, lançada pelo admin)
const formScoreOf = (l, rec, grades = {}) => {
  const f = l.form;
  if (!f || f.mode !== "internal" || !f.quiz || !rec) return null;
  let score = 0, pending = 0, max = 0;
  f.questions.forEach((q, i) => {
    max += q.points;
    if (q.type === "escolha") {
      if (rec.answers?.[i] === q.options[q.answer]) score += q.points;
    } else if (grades[i] === undefined || grades[i] === null) {
      pending++;
    } else {
      score += Number(grades[i]);
    }
  });
  return { score, max, pending };
};

const formItems = (l, rec, grades = {}) =>
  l.form.questions.map((q, i) => {
    const answer = rec.answers?.[i] ?? "";
    const item = { q: q.q, type: q.type, answer, points: l.form.quiz ? q.points : null };
    if (!l.form.quiz) return item;
    if (q.type === "escolha") {
      const correct = answer === q.options[q.answer];
      return { ...item, correctText: q.options[q.answer], gained: correct ? q.points : 0 };
    }
    return { ...item, gained: grades[i] ?? null };
  });

const cleanLesson = (d, existing) => {
  const title = String(d.title || "").trim();
  if (!title) throw new Error("Informe o título da aula.");
  // Cada posição (antes e depois do vídeo) aceita um único teste: Google Forms ou do site
  const form = cleanForm(d.form);
  if (form?.mode === "google" && form.role === "pre" && d.hasPreTest) throw new Error("Antes do vídeo já há o formulário do Google como pré-teste. Desmarque o pré-teste do site.");
  if (form?.mode === "google" && form.role === "pos" && d.hasPostTest) throw new Error("Depois do vídeo já há o formulário do Google como pós-teste. Desmarque o pós-teste do site.");
  return {
    id: existing?.id || crypto.randomUUID(),
    title,
    minutes: Number(d.minutes) || 0,
    videoUrl: String(d.videoUrl || "").trim(),
    minWatchMinutes: Math.max(0, Math.round(Number(d.minWatchMinutes) || 0)),
    form,
    preQuiz: d.hasPreTest ? cleanQuestions(d.preQuiz, "Pré-teste") : null,
    quiz: d.hasPostTest ? cleanQuestions(d.quiz, "Pós-teste") : null,
  };
};

const cleanAnswers = (questions, answers) => {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new Error("Respostas incompletas");
  return questions.map((q, i) => {
    const v = answers[i];
    if (q.type === "escolha") {
      const idx = Number(v);
      if (!(idx >= 0 && idx < q.options.length)) throw new Error(`Pergunta ${i + 1}: escolha uma opção.`);
      return q.options[idx];
    }
    const text = String(v || "").trim();
    if (!text) throw new Error(`Pergunta ${i + 1}: responda.`);
    return text.slice(0, 2000);
  });
};

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);
  const { action, ...data } = await req.json().catch(() => ({}));
  const auth = verify(req.headers.get("authorization")?.replace("Bearer ", ""));
  const s = store();

  // ---------- Login ----------
  if (action === "login") {
    const crm = normalizeCrm(data.crm);
    const user = crm && (await s.get(`users/${crm}`, { type: "json" }));
    if (user && !user.password) return json({ error: "Primeiro acesso: use a aba Primeiro acesso." }, 401);
    if (!user || !checkPassword(String(data.password || ""), user.password))
      return json({ error: "CRM ou senha inválidos" }, 401);
    // Senha provisória (reset do admin): o médico cria e-mail e senha antes de entrar
    if (user.mustChange) return json({ setup: true, crm, name: user.name });
    return json({ token: sign({ sub: crm, role: "user", exp: Date.now() + TWELVE_HOURS }), name: user.name });
  }

  // Login em duas etapas: o médico informa só o CRM e recebe o próximo passo (só o primeiro nome é mostrado)
  if (action === "checkCrm") {
    const crm = normalizeCrm(data.crm);
    const user = crm && (await s.get(`users/${crm}`, { type: "json" }));
    if (!user) return json({ status: "nao_cadastrado" });
    const firstName = String(user.name || "").trim().split(/\s+/)[0] || "";
    const status = !user.password ? "primeiro_acesso" : user.mustChange ? "senha_provisoria" : "senha";
    return json({ status, firstName });
  }

  // Primeiro acesso (sem senha ainda) ou troca da senha provisória após reset do admin
  if (action === "setupAccount") {
    const crm = normalizeCrm(data.crm);
    const user = crm && (await s.get(`users/${crm}`, { type: "json" }));
    if (!user) return json({ error: "CRM não cadastrado. Procure a administração." }, 404);
    if (user.password && !user.mustChange) return json({ error: "Este CRM já tem acesso. Entre com sua senha." }, 400);
    if (user.password && !checkPassword(String(data.currentPassword || ""), user.password))
      return json({ error: "Senha provisória incorreta." }, 401);
    const email = String(data.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Informe um e-mail válido." }, 400);
    const newPassword = String(data.newPassword || "");
    if (newPassword.length < 8) return json({ error: "A senha precisa ter pelo menos 8 caracteres." }, 400);
    // E-mail é único: o reset por e-mail precisa saber exatamente de quem é
    const { blobs: all } = await s.list({ prefix: "users/" });
    for (const b of all) {
      if (b.key === `users/${crm}`) continue;
      const other = await s.get(b.key, { type: "json" });
      if (other?.email === email) return json({ error: "Este e-mail já está em uso por outro médico." }, 400);
    }
    await s.setJSON(`users/${crm}`, { ...user, email, password: hashPassword(newPassword), mustChange: false });
    return json({ token: sign({ sub: crm, role: "user", exp: Date.now() + TWELVE_HOURS }), name: user.name });
  }

  // Administradores: e-mail + senha. Sem e-mail, vale só a senha inicial (ADMIN_PASSWORD) para criar os primeiros admins
  if (action === "adminLogin") {
    const email = String(data.email || "").trim().toLowerCase();
    if (email) {
      const adm = await s.get(`admins/${email}`, { type: "json" });
      if (!adm || !checkPassword(String(data.password || ""), adm.password))
        return json({ error: "E-mail ou senha inválidos" }, 401);
      return json({ token: sign({ sub: email, role: "admin", exp: Date.now() + TWELVE_HOURS }), email });
    }
    if (!ADMIN_PASSWORD || !safeEq(data.password || "", ADMIN_PASSWORD))
      return json({ error: "E-mail ou senha inválidos" }, 401);
    return json({ token: sign({ sub: "bootstrap", role: "admin", exp: Date.now() + TWELVE_HOURS }), email: "" });
  }

  // ---------- Reset de senha por e-mail (públicas) ----------
  // Pede o link: médico pelo CRM, administrador pelo e-mail. Sempre responde igual,
  // para não revelar quem está cadastrado.
  if (action === "requestReset") {
    const kind = data.kind === "admin" ? "admin" : "user";
    let to = null, id = null;
    if (kind === "admin") {
      id = String(data.email || "").trim().toLowerCase();
      const adm = id && (await s.get(`admins/${id}`, { type: "json" }));
      if (adm) to = id;
    } else {
      id = normalizeCrm(data.crm);
      const u = id && (await s.get(`users/${id}`, { type: "json" }));
      if (u?.email) to = u.email;
    }
    if (to) {
      const token = crypto.randomBytes(32).toString("base64url");
      await s.setJSON(`resets/${tokenHash(token)}`, { kind, id, exp: Date.now() + 30 * 60 * 1000 });
      const base = process.env.SITE_URL || new URL(req.url).origin;
      const link = `${base}${kind === "admin" ? "/admin" : "/"}?reset=${token}`;
      await sendMail(to, "Redefinição de senha · Corpo Clínico CONSTAT", `
        <p>Recebemos um pedido para redefinir a sua senha.</p>
        <p><a href="${link}">Criar nova senha</a></p>
        <p>O link vale por 30 minutos e só pode ser usado uma vez. Se não foi você, ignore este e-mail.</p>`);
    }
    return json({ ok: true, message: "Se os dados estiverem cadastrados com e-mail, enviamos o link para a caixa de entrada." });
  }

  if (action === "resetPassword") {
    const token = String(data.token || "");
    const rec = token && (await s.get(`resets/${tokenHash(token)}`, { type: "json" }));
    if (!rec || rec.exp < Date.now()) return json({ error: "Link inválido ou expirado. Peça um novo." }, 400);
    const newPassword = String(data.newPassword || "");
    if (newPassword.length < 8) return json({ error: "A senha precisa ter pelo menos 8 caracteres." }, 400);
    if (rec.kind === "admin") {
      const adm = await s.get(`admins/${rec.id}`, { type: "json" });
      if (!adm) return json({ error: "Administrador não encontrado." }, 404);
      await s.setJSON(`admins/${rec.id}`, { ...adm, password: hashPassword(newPassword) });
    } else {
      const u = await s.get(`users/${rec.id}`, { type: "json" });
      if (!u) return json({ error: "Médico não encontrado." }, 404);
      await s.setJSON(`users/${rec.id}`, { ...u, password: hashPassword(newPassword), mustChange: false });
    }
    await s.delete(`resets/${tokenHash(token)}`);
    return json({ ok: true });
  }

  if (!auth) return json({ error: "Sessão expirada. Entre novamente." }, 401);

  // ---------- Aluno ----------
  if (action === "catalog") {
    const c = await getCatalog(s);
    const u = auth.role === "user" ? await s.get(`users/${auth.sub}`, { type: "json" }) : null;
    const t = await getTurmas(s);
    return json({ catalog: studentCatalog({ modules: c.modules.filter((m) => canSeeModule(u, m, t)) }) });
  }

  if (action === "progress") {
    if (auth.role !== "user") return json({ error: "Acesso negado" }, 403);
    const p = (await s.get(`progress/${auth.sub}`, { type: "json" })) || emptyProgress();
    return json({ progress: p });
  }

  // Tempo de permanência na aula: o navegador envia a cada 15 s, com a aba visível
  if (action === "heartbeat") {
    if (auth.role !== "user") return json({ error: "Acesso negado" }, 403);
    const lesson = await studentLesson(s, auth, data.lessonId);
    if (!lesson) return json({ error: "Aula não encontrada" }, 404);
    const key = `progress/${auth.sub}`;
    const p = (await s.get(key, { type: "json" })) || emptyProgress();
    if (!preDone(p, lesson)) return json({ error: "Faça o pré-teste antes de assistir à aula." }, 400);
    const add = Math.min(Math.max(Number(data.seconds) || 0, 0), MAX_HEARTBEAT_SECONDS);
    p.time[lesson.id] = (p.time[lesson.id] || 0) + add;
    await s.setJSON(key, p);
    return json({ progress: p });
  }

  if (["markWatched", "submitForm", "markFormDone", "submitQuiz"].includes(action)) {
    if (auth.role !== "user") return json({ error: "Acesso negado" }, 403);
    const lesson = await studentLesson(s, auth, data.lessonId);
    if (!lesson) return json({ error: "Aula não encontrada" }, 404);
    const key = `progress/${auth.sub}`;
    const p = (await s.get(key, { type: "json" })) || emptyProgress();

    // Etapa 1 — concluir a aula só depois do tempo mínimo (trava no servidor)
    if (action === "markWatched") {
      if (!preDone(p, lesson)) return json({ error: "Faça o pré-teste antes de liberar a aula." }, 400);
      const required = (lesson.minWatchMinutes || 0) * 60;
      const spent = p.time[lesson.id] || 0;
      if (spent < required) {
        const falta = Math.ceil((required - spent) / 60);
        return json({ error: `Ainda faltam ${falta} min de aula para liberar o próximo passo.` }, 400);
      }
      p.watched[lesson.id] = p.watched[lesson.id] || new Date().toISOString();
      await s.setJSON(key, p);
      return json({ progress: p });
    }

    // Pré-teste (site ou Google Forms) é feito antes do vídeo; os demais passos vêm depois
    const beforeVideo = (action === "markFormDone" && lesson.form?.role === "pre") || (action === "submitQuiz" && data.phase === "pre");
    if (!p.watched[lesson.id] && !beforeVideo) return json({ error: "Conclua a aula antes deste passo." }, 400);

    // Etapa 2 — formulário criado no site
    if (action === "submitForm") {
      if (!lesson.form || lesson.form.mode !== "internal") return json({ error: "Esta aula não tem formulário no site." }, 400);
      if (p.forms[lesson.id]) return json({ error: "Formulário já enviado." }, 400);
      const answers = cleanAnswers(lesson.form.questions, data.answers);
      p.forms[lesson.id] = { at: new Date().toISOString(), answers };
      // A nota é calculada ao ler (formScoreOf), então nada extra é gravado aqui
      await s.setJSON(key, p);
      return json({ progress: p });
    }

    // Etapa 2 — Google Forms: o aluno confirma que preencheu (o Forms guarda as respostas)
    if (action === "markFormDone") {
      if (!lesson.form || lesson.form.mode !== "google") return json({ error: "Esta aula não usa Google Forms." }, 400);
      p.forms[lesson.id] = p.forms[lesson.id] || { at: new Date().toISOString(), external: true };
      await s.setJSON(key, p);
      return json({ progress: p });
    }

    // Etapa 3 — testes
    const phase = data.phase;
    if (phase !== "pre" && phase !== "post") return json({ error: "Fase inválida" }, 400);
    const questions = phase === "pre" ? lesson.preQuiz : lesson.quiz;
    if (!questions) return json({ error: phase === "pre" ? "Esta aula não tem pré-teste." : "Esta aula não tem pós-teste." }, 400);
    if (!Array.isArray(data.answers) || data.answers.length !== questions.length)
      return json({ error: "Respostas incompletas" }, 400);
    if (phase === "post" && lesson.form && !p.forms[lesson.id])
      return json({ error: "Preencha o formulário antes do pós-teste." }, 400);

    const correct = questions.filter((q, i) => data.answers[i] === q.answer).length;
    const score = correct / questions.length;
    const record = p[phase][lesson.id] || { attempts: 0, bestScore: 0, passed: false, history: [] };

    if (phase === "pre") {
      if (record.attempts >= 1) return json({ error: "O pré-teste tem uma tentativa só." }, 400);
    } else {
      if (record.passed) return json({ error: "Você já foi aprovado nesta aula." }, 400);
      if (record.attempts >= MAX_POST_ATTEMPTS) return json({ error: "Limite de tentativas atingido." }, 400);
    }

    record.attempts += 1;
    record.bestScore = Math.max(record.bestScore, score);
    record.history.push({ at: new Date().toISOString(), score });
    if (phase === "post") record.passed = score >= PASS_SCORE;
    p[phase][lesson.id] = record;
    await s.setJSON(key, p);
    return json({ score, correct, total: questions.length, passed: phase === "post" ? record.passed : null, progress: p });
  }

  // ---------- Administrador ----------
  if (auth.role !== "admin") return json({ error: "Acesso restrito ao administrador" }, 403);

  if (action === "adminCatalog") return json({ catalog: await getCatalog(s) });

  if (action === "adminSaveModule") {
    const catalog = await getCatalog(s);
    const title = String(data.title || "").trim();
    if (!title) return json({ error: "Informe o título do módulo." }, 400);
    const t = await getTurmas(s);
    const courseId = data.courseId ? String(data.courseId) : null;
    if (courseId && !t.courses.some((c) => c.id === courseId)) return json({ error: "Curso não encontrado." }, 400);
    if (data.id) {
      const m = catalog.modules.find((x) => x.id === data.id);
      if (!m) return json({ error: "Módulo não encontrado" }, 404);
      m.title = title;
      m.description = String(data.description || "").trim();
      if ("courseId" in data) {
        m.courseId = courseId;
        m.turmaIds = [];
      }
    } else {
      catalog.modules.push({ id: crypto.randomUUID(), title, description: String(data.description || "").trim(), courseId, lessons: [] });
    }
    await saveCatalog(s, catalog);
    return json({ catalog });
  }

  if (action === "adminDeleteModule") {
    const catalog = await getCatalog(s);
    catalog.modules = catalog.modules.filter((m) => m.id !== data.id);
    await saveCatalog(s, catalog);
    return json({ catalog });
  }

  if (action === "adminSaveLesson") {
    const catalog = await getCatalog(s);
    const m = catalog.modules.find((x) => x.id === data.moduleId);
    if (!m) return json({ error: "Módulo não encontrado" }, 404);
    const existing = data.id ? m.lessons.find((l) => l.id === data.id) : null;
    if (data.id && !existing) return json({ error: "Aula não encontrada" }, 404);
    const lesson = cleanLesson(data, existing);
    if (existing) Object.assign(existing, lesson);
    else m.lessons.push(lesson);
    await saveCatalog(s, catalog);
    return json({ catalog });
  }

  if (action === "adminMoveLesson") {
    const catalog = await getCatalog(s);
    const m = catalog.modules.find((x) => x.id === data.moduleId);
    const i = m ? m.lessons.findIndex((l) => l.id === data.lessonId) : -1;
    if (i < 0) return json({ error: "Aula não encontrada" }, 404);
    const j = data.direction === "up" ? i - 1 : i + 1;
    if (j >= 0 && j < m.lessons.length) {
      [m.lessons[i], m.lessons[j]] = [m.lessons[j], m.lessons[i]];
      await saveCatalog(s, catalog);
    }
    return json({ catalog });
  }

  if (action === "adminDeleteLesson") {
    const catalog = await getCatalog(s);
    const m = catalog.modules.find((x) => x.id === data.moduleId);
    if (m) m.lessons = m.lessons.filter((l) => l.id !== data.lessonId);
    await saveCatalog(s, catalog);
    return json({ catalog });
  }

  // Nota de resposta livre (ou ajuste) feita pelo admin na aba Respostas
  if (action === "adminGradeForm") {
    const crm = normalizeCrm(data.crm);
    const lesson = findLesson(await getCatalog(s), data.lessonId);
    if (!lesson || !lesson.form?.quiz) return json({ error: "Esta aula não tem formulário com nota." }, 400);
    const key = `progress/${crm}`;
    const p = (await s.get(key, { type: "json" })) || emptyProgress();
    if (!p.forms[lesson.id]) return json({ error: "Este médico ainda não respondeu o formulário." }, 400);
    const grades = { ...(p.grades?.[lesson.id] || {}) };
    Object.entries(data.grades || {}).forEach(([i, v]) => {
      const q = lesson.form.questions[Number(i)];
      if (!q || q.type !== "texto" || v === "" || v == null) return;
      const n = Number(v);
      if (!(n >= 0)) return;
      grades[i] = Math.min(q.points, n);
    });
    p.grades = { ...(p.grades || {}), [lesson.id]: grades };
    await s.setJSON(key, p);
    return json({ ok: true });
  }

  // Nota do formulário do Google (pré ou pós): o admin lança a porcentagem que o médico tirou
  if (action === "adminSetExternalScore") {
    const crm = normalizeCrm(data.crm);
    const lesson = findLesson(await getCatalog(s), data.lessonId);
    if (!lesson || !isGoogleForm(lesson) || !["pre", "pos"].includes(lesson.form.role))
      return json({ error: "Esta aula não tem formulário do Google como teste." }, 400);
    const score = Number(data.score);
    if (!(score >= 0 && score <= 100)) return json({ error: "Informe uma nota de 0 a 100." }, 400);
    const key = `progress/${crm}`;
    const p = (await s.get(key, { type: "json" })) || emptyProgress();
    if (!p.forms[lesson.id]) return json({ error: "Este médico ainda não marcou o formulário como preenchido." }, 400);
    const ratio = score / 100;
    const phase = lesson.form.role === "pre" ? "pre" : "post";
    const record = p[phase][lesson.id] || { attempts: 0, bestScore: 0, passed: false, history: [] };
    record.attempts += 1;
    record.bestScore = Math.max(record.bestScore, ratio);
    record.history.push({ at: new Date().toISOString(), score: ratio, external: true });
    if (phase === "post") record.passed = ratio >= PASS_SCORE;
    p[phase][lesson.id] = record;
    await s.setJSON(key, p);
    return json({ ok: true });
  }

  if (action === "adminReport" || action === "adminResponses") {
    const lessons = allLessons(await getCatalog(s));
    const { blobs } = await s.list({ prefix: "users/" });
    const users = [];
    for (const b of blobs) {
      const u = await s.get(b.key, { type: "json" });
      const crm = b.key.split("/")[1];
      const p = (await s.get(`progress/${crm}`, { type: "json" })) || emptyProgress();
      const done = lessons.filter((l) => lessonDone(p, l)).length;
      users.push({
        crm,
        name: u.name,
        progressPct: lessons.length ? Math.round((done / lessons.length) * 100) : 0,
        lessons: lessons.map((l) => ({
          lessonId: l.id,
          lesson: l.title,
          module: l.moduleTitle,
          watched: !!p.watched[l.id],
          watchedAt: p.watched[l.id] || null,
          watchedMinutes: Math.round(((p.time[l.id] || 0) / 60) * 10) / 10,
          requiredMinutes: l.minWatchMinutes || 0,
          form: l.form ? (p.forms[l.id] ? "respondido" : "pendente") : "—",
          formRole: isGoogleForm(l) ? l.form.role || "formulario" : null,
          formScore: formScoreOf(l, p.forms[l.id], p.grades?.[l.id]),
          pre: p.pre[l.id]?.bestScore ?? null,
          postPassed: !!p.post[l.id]?.passed,
          postAttempts: p.post[l.id]?.attempts ?? 0,
        })),
        responses: lessons
          .filter((l) => l.form?.mode === "internal" && p.forms[l.id])
          .map((l) => ({
            lessonId: l.id,
            lesson: l.title,
            module: l.moduleTitle,
            at: p.forms[l.id].at,
            quiz: !!l.form.quiz,
            items: formItems(l, p.forms[l.id], p.grades?.[l.id]),
            score: formScoreOf(l, p.forms[l.id], p.grades?.[l.id]),
          })),
      });
    }
    if (action === "adminResponses") return json({ users });
    return json({ users, lessons: lessons.map((l) => ({ id: l.id, title: l.title })) });
  }

  // Cadastro só com CRM e nome: o médico escolhe e-mail e senha no primeiro acesso
  if (action === "adminCreateUser") {
    const crm = normalizeCrm(data.crm);
    if (!crm || !String(data.name || "").trim()) return json({ error: "Informe CRM e nome." }, 400);
    if (await s.get(`users/${crm}`, { type: "json" })) return json({ error: "Este CRM já está cadastrado." }, 400);
    await s.setJSON(`users/${crm}`, { name: String(data.name).trim(), email: "", password: null, mustChange: false, turmaIds: [] });
    return json({ ok: true, crm });
  }

  // Excluir médico (cadastro e progresso)
  if (action === "adminDeleteUser") {
    const crm = normalizeCrm(data.crm);
    if (!crm) return json({ error: "CRM inválido" }, 400);
    await s.delete(`users/${crm}`);
    await s.delete(`progress/${crm}`);
    return json({ ok: true });
  }

  if (action === "adminListAdmins") {
    const { blobs } = await s.list({ prefix: "admins/" });
    return json({ admins: blobs.map((b) => b.key.split("/")[1]) });
  }

  if (action === "adminAddAdmin") {
    const email = String(data.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Informe um e-mail válido." }, 400);
    const password = String(data.password || "");
    if (password.length < 8) return json({ error: "A senha precisa ter pelo menos 8 caracteres." }, 400);
    if (await s.get(`admins/${email}`, { type: "json" })) return json({ error: "Este administrador já existe." }, 400);
    await s.setJSON(`admins/${email}`, { password: hashPassword(password), createdBy: auth.sub, createdAt: new Date().toISOString() });
    return json({ ok: true, email });
  }

  // Remove administrador (não pode remover a si mesmo nem deixar o sistema sem admin)
  if (action === "adminRemoveAdmin") {
    const email = String(data.email || "").trim().toLowerCase();
    if (email === auth.sub) return json({ error: "Você não pode remover o próprio acesso." }, 400);
    const { blobs } = await s.list({ prefix: "admins/" });
    if (blobs.length <= 1) return json({ error: "Deve haver pelo menos um administrador." }, 400);
    await s.delete(`admins/${email}`);
    return json({ ok: true });
  }

  if (action === "adminTurmas") return json({ turmas: await getTurmas(s) });

  if (action === "adminSaveCourse") {
    const t = await getTurmas(s);
    const name = String(data.name || "").trim();
    if (!name) return json({ error: "Informe o nome do curso." }, 400);
    if (t.courses.some((c) => norm(c.name) === norm(name) && c.id !== data.id)) return json({ error: "Já existe um curso com este nome." }, 400);
    if (data.id) {
      const c = t.courses.find((x) => x.id === data.id);
      if (!c) return json({ error: "Curso não encontrado" }, 404);
      c.name = name;
    } else {
      t.courses.push({ id: crypto.randomUUID(), name });
    }
    await saveTurmas(s, t);
    return json({ turmas: t });
  }

  if (action === "adminDeleteCourse") {
    const catalog = await getCatalog(s);
    if (catalog.modules.some((m) => m.courseId === data.id))
      return json({ error: "Este curso tem módulos. Troque o curso dos módulos ou exclua-os antes." }, 400);
    const t = await getTurmas(s);
    t.courses = t.courses.filter((c) => c.id !== data.id);
    await saveTurmas(s, t);
    return json({ turmas: t });
  }

  if (action === "adminSaveTurma") {
    const t = await getTurmas(s);
    const name = String(data.name || "").trim();
    if (!name) return json({ error: "Informe o nome da turma." }, 400);
    if (t.classes.some((c) => norm(c.name) === norm(name) && c.id !== data.id))
      return json({ error: "Já existe uma turma com este nome." }, 400);
    if (data.id) {
      const c = t.classes.find((x) => x.id === data.id);
      if (!c) return json({ error: "Turma não encontrada" }, 404);
      c.name = name;
    } else {
      t.classes.push({ id: crypto.randomUUID(), name });
    }
    await saveTurmas(s, t);
    return json({ turmas: t });
  }

  // Vincula as turmas a um curso (uma turma pode estar em vários cursos)
  if (action === "adminSetCourseTurmas") {
    const t = await getTurmas(s);
    const course = t.courses.find((c) => c.id === data.id);
    if (!course) return json({ error: "Curso não encontrado" }, 404);
    course.turmaIds = [...new Set((data.turmaIds || []).filter((id) => t.classes.some((c) => c.id === id)))];
    await saveTurmas(s, t);
    return json({ turmas: t });
  }

  if (action === "adminDeleteTurma") {
    const t = await getTurmas(s);
    t.classes = t.classes.filter((c) => c.id !== data.id);
    t.courses.forEach((c) => { c.turmaIds = c.turmaIds.filter((id) => id !== data.id); });
    await removeTurmasFromUsers(s, [data.id]);
    await saveTurmas(s, t);
    return json({ turmas: t });
  }

  // Define os médicos de uma turma (seleção em lote; quem não estiver marcado sai da turma)
  if (action === "adminSetTurmaMembers") {
    const t = await getTurmas(s);
    const turma = t.classes.find((c) => c.id === data.id);
    if (!turma) return json({ error: "Turma não encontrada" }, 404);
    const chosen = new Set((data.crms || []).map(normalizeCrm).filter(Boolean));
    const { blobs } = await s.list({ prefix: "users/" });
    let count = 0;
    for (const b of blobs) {
      const crm = b.key.split("/")[1];
      const u = await s.get(b.key, { type: "json" });
      const has = (u.turmaIds || []).includes(turma.id);
      const want = chosen.has(crm);
      if (has === want) { if (want) count++; continue; }
      const turmaIds = want ? [...(u.turmaIds || []), turma.id] : (u.turmaIds || []).filter((x) => x !== turma.id);
      await s.setJSON(b.key, { ...u, turmaIds });
      if (want) count++;
    }
    return json({ ok: true, count });
  }

  if (action === "adminSetUserTurmas") {
    const crm = normalizeCrm(data.crm);
    const user = crm && (await s.get(`users/${crm}`, { type: "json" }));
    if (!user) return json({ error: "Médico não encontrado" }, 404);
    const t = await getTurmas(s);
    const ids = [...new Set((data.turmaIds || []).filter((id) => t.classes.some((c) => c.id === id)))];
    await s.setJSON(`users/${crm}`, { ...user, turmaIds: ids });
    return json({ ok: true });
  }

  // Lê uma planilha do Google Sheets compartilhada com "qualquer pessoa com o link" (primeira aba, em CSV)
  if (action === "adminImportSheet") {
    const m = String(data.url || "").match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/);
    if (!m) return json({ error: "Cole o link de uma planilha do Google Sheets." }, 400);
    const res = await fetch(`https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv`, { redirect: "follow" });
    if (!res.ok || !/text\/csv/.test(res.headers.get("content-type") || ""))
      return json({ error: "Não consegui abrir a planilha. Confira se ela está compartilhada como 'qualquer pessoa com o link'." }, 400);
    const csv = await res.text();
    if (csv.length > 2_000_000) return json({ error: "Planilha grande demais." }, 400);
    return json({ csv });
  }

  // Define em quais turmas um módulo aparece (vazio = aberto a todos)
  if (action === "adminSetModuleTurmas") {
    const catalog = await getCatalog(s);
    const m = catalog.modules.find((x) => x.id === data.id);
    if (!m) return json({ error: "Módulo não encontrado" }, 404);
    const t = await getTurmas(s);
    m.turmaIds = [...new Set((data.turmaIds || []).filter((id) => t.classes.some((c) => c.id === id)))];
    await saveCatalog(s, catalog);
    return json({ catalog });
  }

  // Importação em lote: não cria CRM repetido; em CRM já cadastrado, só acrescenta turmas
  if (action === "adminImportUsers") {
    const rows = Array.isArray(data.rows) ? data.rows.slice(0, 2000) : [];
    const t = await getTurmas(s);
    const { blobs } = await s.list({ prefix: "users/" });
    const seen = new Set(blobs.map((b) => b.key.split("/")[1]));
    const results = [];
    let created = 0;
    for (const r of rows) {
      const crm = normalizeCrm(r.crm);
      const name = String(r.name || "").trim();
      if (!crm || !name) { results.push({ crm: r.crm || "", name, status: "erro", msg: "CRM e nome são obrigatórios" }); continue; }
      const ids = [];
      let bad = null;
      String(r.turmas || "").split("|").map((x) => x.trim()).filter(Boolean).forEach((entry) => {
        // Aceita "Turma" ou "Curso > Turma" (com curso, a turma precisa estar vinculada a ele)
        const parts = entry.split(">").map((x) => x.trim());
        const className = parts[parts.length - 1];
        const course = parts.length > 1 ? t.courses.find((c) => norm(c.name) === norm(parts[0])) : null;
        const cls = t.classes.find((c) => norm(c.name) === norm(className) && (!parts.length || parts.length === 1 || (course && course.turmaIds.includes(c.id))));
        if (!cls) bad = bad || `turma não encontrada: ${entry}`;
        else ids.push(cls.id);
      });
      if (bad) { results.push({ crm, name, status: "erro", msg: bad }); continue; }
      if (seen.has(crm)) {
        // Já cadastrado: só acrescenta turmas; nome, senha e e-mail não mudam
        const existing = await s.get(`users/${crm}`, { type: "json" });
        const before = existing.turmaIds || [];
        const merged = [...new Set([...before, ...ids])];
        if (ids.length && merged.length !== before.length) {
          await s.setJSON(`users/${crm}`, { ...existing, turmaIds: merged });
          results.push({ crm, name, status: "já cadastrado · turmas acrescentadas" });
        } else {
          results.push({ crm, name, status: "já cadastrado" });
        }
        continue;
      }
      await s.setJSON(`users/${crm}`, { name, email: "", password: null, mustChange: false, turmaIds: [...new Set(ids)] });
      seen.add(crm);
      created++;
      results.push({ crm, name, status: "cadastrado" });
    }
    return json({ created, results });
  }

  // Reset pelo admin: senha provisória = CRM + "#10"; o médico troca no próximo login
  if (action === "adminResetUser") {
    const crm = normalizeCrm(data.crm);
    const user = crm && (await s.get(`users/${crm}`, { type: "json" }));
    if (!user) return json({ error: "Médico não encontrado" }, 404);
    const provisional = `${crm}#10`;
    await s.setJSON(`users/${crm}`, { ...user, password: hashPassword(provisional), mustChange: true });
    return json({ ok: true, provisional });
  }

  if (action === "adminUsers") {
    const t = await getTurmas(s);
    const { blobs } = await s.list({ prefix: "users/" });
    const users = [];
    for (const b of blobs) {
      const u = await s.get(b.key, { type: "json" });
      const turmaIds = u.turmaIds || [];
      users.push({
        crm: b.key.split("/")[1],
        name: u.name,
        email: u.email || "",
        status: !u.password ? "primeiro acesso pendente" : u.mustChange ? "senha provisória" : "ativo",
        turmaIds,
        turmas: turmaIds.map((id) => turmaLabel(t, id)).filter(Boolean),
      });
    }
    return json({ users, turmas: t });
  }

  return json({ error: "Ação desconhecida" }, 400);
};
