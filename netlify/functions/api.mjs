import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

const SECRET = process.env.SESSION_SECRET || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const PASS_SCORE = 0.9;
const MAX_POST_ATTEMPTS = 3;
const TWELVE_HOURS = 12 * 60 * 60 * 1000;

// consistency "strong": leituras logo após uma gravação refletem a mudança (evita módulo/aula que "volta")
const store = () => getStore({ name: "safeacademy", consistency: "strong" });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ---------- Senhas e sessão ----------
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
const allLessons = (c) => c.modules.flatMap((m) => m.lessons.map((l) => ({ ...l, moduleId: m.id })));
const findLesson = (c, id) => allLessons(c).find((l) => l.id === id);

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
      preQuiz: l.preQuiz ? l.preQuiz.map((q) => ({ q: q.q, options: q.options })) : null,
      quiz: l.quiz ? l.quiz.map((q) => ({ q: q.q, options: q.options })) : null,
    })),
  })),
});

const emptyProgress = () => ({ watched: {}, pre: {}, post: {} });

// Aula concluída: assistida e, se houver pós-teste, aprovado nele
const lessonDone = (p, l) => !!p.watched[l.id] && (!l.quiz || !!p.post[l.id]?.passed);

// Valida uma lista de perguntas (pré-teste ou pós-teste)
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

// Normaliza uma aula vinda do painel. O pré-teste é opcional.
const cleanLesson = (d, existing) => {
  const title = String(d.title || "").trim();
  if (!title) throw new Error("Informe o título da aula.");
  return {
    id: existing?.id || crypto.randomUUID(),
    title,
    minutes: Number(d.minutes) || 0,
    videoUrl: String(d.videoUrl || "").trim(),
    preQuiz: d.hasPreTest ? cleanQuestions(d.preQuiz, "Pré-teste") : null,
    quiz: d.hasPostTest ? cleanQuestions(d.quiz, "Pós-teste") : null,
  };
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
    if (!user || !checkPassword(String(data.password || ""), user.password))
      return json({ error: "CRM ou senha inválidos" }, 401);
    return json({ token: sign({ sub: crm, role: "user", exp: Date.now() + TWELVE_HOURS }), name: user.name });
  }

  if (action === "adminLogin") {
    if (!ADMIN_PASSWORD || !safeEq(data.password || "", ADMIN_PASSWORD))
      return json({ error: "Senha inválida" }, 401);
    return json({ token: sign({ sub: "admin", role: "admin", exp: Date.now() + TWELVE_HOURS }) });
  }

  if (!auth) return json({ error: "Sessão expirada. Entre novamente." }, 401);

  // ---------- Aluno ----------
  if (action === "catalog") {
    return json({ catalog: studentCatalog(await getCatalog(s)) });
  }

  if (action === "progress") {
    if (auth.role !== "user") return json({ error: "Acesso negado" }, 403);
    const p = (await s.get(`progress/${auth.sub}`, { type: "json" })) || emptyProgress();
    return json({ progress: p });
  }

  if (action === "markWatched" || action === "submitQuiz") {
    if (auth.role !== "user") return json({ error: "Acesso negado" }, 403);
    const catalog = await getCatalog(s);
    const lesson = findLesson(catalog, data.lessonId);
    if (!lesson) return json({ error: "Aula não encontrada" }, 404);

    const key = `progress/${auth.sub}`;
    const p = (await s.get(key, { type: "json" })) || emptyProgress();

    if (action === "markWatched") {
      p.watched[lesson.id] = p.watched[lesson.id] || new Date().toISOString();
      await s.setJSON(key, p);
      return json({ progress: p });
    }

    const phase = data.phase;
    if (phase !== "pre" && phase !== "post") return json({ error: "Fase inválida" }, 400);
    const questions = phase === "pre" ? lesson.preQuiz : lesson.quiz;
    if (!questions) return json({ error: phase === "pre" ? "Esta aula não tem pré-teste." : "Esta aula não tem pós-teste." }, 400);
    if (!Array.isArray(data.answers) || data.answers.length !== questions.length)
      return json({ error: "Respostas incompletas" }, 400);

    const correct = questions.filter((q, i) => data.answers[i] === q.answer).length;
    const score = correct / questions.length;
    const record = p[phase][lesson.id] || { attempts: 0, bestScore: 0, passed: false, history: [] };

    if (phase === "pre") {
      if (record.attempts >= 1) return json({ error: "O pré-teste tem uma tentativa só." }, 400);
    } else {
      if (!p.watched[lesson.id]) return json({ error: "Assista à aula antes do pós-teste." }, 400);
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

  if (action === "adminCatalog") {
    return json({ catalog: await getCatalog(s) });
  }

  if (action === "adminSaveModule") {
    const catalog = await getCatalog(s);
    const title = String(data.title || "").trim();
    if (!title) return json({ error: "Informe o título do módulo." }, 400);
    if (data.id) {
      const m = catalog.modules.find((x) => x.id === data.id);
      if (!m) return json({ error: "Módulo não encontrado" }, 404);
      m.title = title;
      m.description = String(data.description || "").trim();
    } else {
      catalog.modules.push({ id: crypto.randomUUID(), title, description: String(data.description || "").trim(), lessons: [] });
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

  if (action === "adminReport") {
    const catalog = await getCatalog(s);
    const lessons = allLessons(catalog);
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
          lesson: l.title,
          watched: !!p.watched[l.id],
          pre: p.pre[l.id]?.bestScore ?? null,
          postPassed: !!p.post[l.id]?.passed,
          postAttempts: p.post[l.id]?.attempts ?? 0,
        })),
      });
    }
    return json({ users, lessons: lessons.map((l) => ({ id: l.id, title: l.title })) });
  }

  if (action === "adminCreateUser") {
    const crm = normalizeCrm(data.crm);
    if (!crm || !data.name || !data.password || data.password.length < 8)
      return json({ error: "Informe CRM, nome e senha (mínimo 8 caracteres)." }, 400);
    await s.setJSON(`users/${crm}`, { name: String(data.name).trim(), password: hashPassword(data.password) });
    return json({ ok: true, crm });
  }

  return json({ error: "Ação desconhecida" }, 400);
};
