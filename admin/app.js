// SWE-Questions admin — single-page app.
//
// Configure once, then deploy as a static site (e.g. GitHub Pages).
// See README.md for the OAuth App + Cloudflare Worker setup.

const CONFIG = {
  owner: "alexej1983",
  repo: "SWE-Questions",
  branch: "main",
  manifestPath: "manifest.json",
  categoriesPath: "categories.json",
  // GitHub OAuth App client ID (public — safe to ship in the bundle).
  clientId: "Ov23lifslXqF4qIea2lZ",
  // Cloudflare Worker (or other proxy) that forwards the two OAuth endpoints with CORS.
  oauthProxy: "https://swe-questions-oauth.alexej-c.workers.dev",
  // Scope needed to commit. `public_repo` is enough for a public repo; use `repo` for private.
  scope: "public_repo",
};

const TOKEN_KEY = "swe_admin_token";

// ---------- Tiny DOM helpers ----------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "html") node.innerHTML = v;
    else if (v != null) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
};
const show = (node) => node.classList.remove("hidden");
const hide = (node) => node.classList.add("hidden");
const toast = (msg, kind = "info") => {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast ${kind}`;
  show(t);
  clearTimeout(toast._t);
  toast._t = setTimeout(() => hide(t), 3500);
};

// ---------- App state ----------
const state = {
  token: localStorage.getItem(TOKEN_KEY) || null,
  user: null,
  manifest: null, // { version, topics: { key: version } }
  manifestSha: null,
  topics: {}, // key -> { questions, sha, dirty, originalJson, isNew? }
  categories: {}, // key -> { name, icon, tagline, color }
  categoriesSha: null, // null if categories.json doesn't exist remotely yet
  categoriesOriginalJson: "",
  categoriesDirty: false,
  currentTopic: null,
  editingQuestionId: null,
  categoryModalMode: null, // "add" | "edit"
  editingCategoryId: null, // set when categoryModalMode === "edit"
};

// ---------- GitHub API ----------
const gh = {
  async req(path, opts = {}) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.headers || {}),
    };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (opts.body && typeof opts.body !== "string") {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(`https://api.github.com${path}`, { ...opts, headers });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub ${res.status}: ${text}`);
    }
    return res.status === 204 ? null : res.json();
  },
  me() {
    return this.req("/user");
  },
  getContents(path) {
    return this.req(
      `/repos/${CONFIG.owner}/${CONFIG.repo}/contents/${encodeURIComponent(path)}?ref=${CONFIG.branch}`,
    );
  },
  putContents(path, { message, content, sha }) {
    // Omit `sha` entirely for a brand-new file — GitHub's contents API uses
    // its presence/absence to distinguish "update" from "create", and
    // rejects an explicit null/empty sha on create.
    const body = { message, content, branch: CONFIG.branch };
    if (sha) body.sha = sha;
    return this.req(`/repos/${CONFIG.owner}/${CONFIG.repo}/contents/${encodeURIComponent(path)}`, {
      method: "PUT",
      body,
    });
  },
};

// base64 helpers that handle UTF-8 (Swedish characters!) correctly.
const b64encode = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str)));
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

// ---------- OAuth device flow (via proxy) ----------
const oauth = {
  async startDeviceFlow() {
    const res = await fetch(`${CONFIG.oauthProxy}/login/device/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: CONFIG.clientId, scope: CONFIG.scope }),
    });
    if (!res.ok) throw new Error(`device code: ${res.status}`);
    return res.json(); // { device_code, user_code, verification_uri, expires_in, interval }
  },
  async pollForToken({ device_code, interval }, onTick) {
    const pollMs = Math.max(5, interval || 5) * 1000;
    // GitHub may extend the interval via slow_down; respect it.
    let currentInterval = pollMs;
    while (true) {
      await new Promise((r) => setTimeout(r, currentInterval));
      const res = await fetch(`${CONFIG.oauthProxy}/login/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: CONFIG.clientId,
          device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
      const data = await res.json();
      if (data.access_token) return data.access_token;
      if (data.error === "authorization_pending") {
        onTick && onTick("Waiting for you to authorize…");
        continue;
      }
      if (data.error === "slow_down") {
        currentInterval += 5000;
        continue;
      }
      if (data.error === "expired_token") throw new Error("Code expired. Try signing in again.");
      if (data.error === "access_denied") throw new Error("Authorization denied.");
      throw new Error(data.error_description || data.error || "OAuth failed");
    }
  },
};

// ---------- Data loading ----------
async function loadManifest() {
  const file = await gh.getContents(CONFIG.manifestPath);
  state.manifest = JSON.parse(b64decode(file.content));
  state.manifestSha = file.sha;
}

async function loadTopic(key) {
  if (state.topics[key]) return state.topics[key];
  const path = `${key}.json`;
  const file = await gh.getContents(path);
  const json = b64decode(file.content);
  const questions = JSON.parse(json);
  state.topics[key] = {
    questions,
    sha: file.sha,
    dirty: false,
    originalJson: json,
  };
  return state.topics[key];
}

function markDirty(key) {
  const t = state.topics[key];
  if (!t) return;
  const currentJson = serializeQuestions(t.questions);
  t.dirty = currentJson !== t.originalJson;
  renderDirtyState();
  renderTopicList();
}

function serializeQuestions(questions) {
  // Match the repo's existing formatting: 2-space indent, trailing newline.
  return JSON.stringify(questions, null, 2) + "\n";
}

function dirtyTopics() {
  return Object.entries(state.topics)
    .filter(([, t]) => t.dirty)
    .map(([key]) => key);
}

function serializeCategories(categories) {
  return JSON.stringify(categories, null, 2) + "\n";
}

async function loadCategories() {
  try {
    const file = await gh.getContents(CONFIG.categoriesPath);
    const json = b64decode(file.content);
    state.categories = JSON.parse(json);
    state.categoriesSha = file.sha;
    state.categoriesOriginalJson = json;
  } catch (e) {
    // categories.json doesn't exist in the repo yet — start from an empty
    // map; publishing will create the file (sha omitted on create).
    state.categories = {};
    state.categoriesSha = null;
    state.categoriesOriginalJson = serializeCategories({});
  }
}

function markCategoriesDirty() {
  state.categoriesDirty = serializeCategories(state.categories) !== state.categoriesOriginalJson;
  renderDirtyState();
}

/** Drop blank optional fields so "left empty" means "not specified" rather than an explicit empty string. */
function cleanCategoryMeta(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v) out[k] = v;
  }
  return out;
}

// ---------- Render: topbar / auth ----------
function renderAuth() {
  $("#repo-label").textContent = `${CONFIG.owner}/${CONFIG.repo}`;
  const status = $("#auth-status");
  const signin = $("#signin-btn");
  const signout = $("#signout-btn");
  if (state.user) {
    status.textContent = `signed in as @${state.user.login}`;
    status.classList.remove("muted");
    hide(signin);
    show(signout);
    show($("#app"));
  } else {
    status.textContent = "not signed in";
    status.classList.add("muted");
    show(signin);
    hide(signout);
    hide($("#app"));
  }
}

// ---------- Render: sidebar ----------
function renderTopicList() {
  const list = $("#topic-list");
  list.innerHTML = "";
  if (!state.manifest) return;
  $("#manifest-version").textContent = `v${state.manifest.version}`;

  // Union of known manifest topics and any brand-new ones created this
  // session (not in the manifest yet, so not to be missed on the sidebar).
  const keys = new Set([...Object.keys(state.manifest.topics), ...Object.keys(state.topics)]);
  const entries = [...keys].sort((a, b) => a.localeCompare(b));

  for (const key of entries) {
    const t = state.topics[key];
    const isNew = !!t?.isNew;
    const version = isNew ? "new" : state.manifest.topics[key];
    const meta = state.categories[key] || {};
    const isActive = key === state.currentTopic;
    const isDirty = !!t?.dirty;
    const li = el(
      "li",
      {
        class: `topic-item${isActive ? " active" : ""}${isDirty ? " dirty" : ""}${isNew ? " new" : ""}`,
        onclick: () => selectTopic(key),
      },
      [
        el("span", { class: "topic-info" }, [
          el("span", { class: "topic-icon" }, meta.icon || "📘"),
          el("span", { class: "topic-name" }, meta.name || key),
        ]),
        el("span", { class: "topic-version" }, isNew ? "new" : `v${version}`),
      ],
    );
    list.appendChild(li);
  }
}

// ---------- Render: question list ----------
function renderQuestions() {
  const container = $("#questions");
  container.innerHTML = "";
  const key = state.currentTopic;
  if (!key) {
    hide(container);
    show($("#empty-state"));
    $("#topic-title").textContent = "Select a topic";
    $("#topic-meta").textContent = "";
    $("#topic-tagline").textContent = "";
    $("#add-question-btn").disabled = true;
    $("#edit-category-btn").disabled = true;
    return;
  }
  hide($("#empty-state"));
  show(container);
  const t = state.topics[key];
  const meta = state.categories[key] || {};
  const versionLabel = t.isNew ? "new" : `v${state.manifest.topics[key]}`;
  $("#topic-title").textContent = `${meta.icon || "📘"}  ${meta.name || key}`;
  $("#topic-meta").textContent =
    `${t.questions.length} question${t.questions.length === 1 ? "" : "s"} · ${key}.json · ${versionLabel}`;
  $("#topic-tagline").textContent = meta.tagline || "";
  $("#add-question-btn").disabled = false;
  $("#edit-category-btn").disabled = false;

  t.questions.forEach((q, idx) => {
    const card = el("article", { class: "qcard", dataset: { id: String(q.id) } }, [
      el("header", { class: "qcard-header" }, [
        el("span", { class: "qcard-num" }, `#${q.id}`),
        el("span", { class: `pill diff-${q.difficulty}` }, q.difficulty || "—"),
        el("div", { class: "qcard-actions" }, [
          el("button", { class: "btn ghost small", onclick: () => openQuestionModal(q.id) }, "Edit"),
          el(
            "button",
            { class: "btn danger small", onclick: () => deleteQuestion(q.id) },
            "Delete",
          ),
        ]),
      ]),
      el("p", { class: "qcard-q" }, q.question),
      el(
        "ol",
        { class: "qcard-opts" },
        q.options.map((opt, i) =>
          el("li", { class: i === q.correctIndex ? "correct" : "" }, opt),
        ),
      ),
      el("p", { class: "qcard-exp muted" }, q.explanation),
    ]);
    container.appendChild(card);
  });
}

function renderDirtyState() {
  const dirty = dirtyTopics();
  const anyDirty = dirty.length > 0 || state.categoriesDirty;
  $("#publish-btn").disabled = !anyDirty;
  const banner = $("#dirty-banner");
  if (anyDirty) {
    const labels = dirty.map((key) => (state.topics[key].isNew ? `${key} (new)` : key));
    if (state.categoriesDirty) labels.push("categories.json");
    banner.querySelector("span").textContent = `Unpublished changes in: ${labels.join(", ")}`;
    show(banner);
  } else {
    hide(banner);
  }
}

// ---------- Actions ----------
async function selectTopic(key) {
  state.currentTopic = key;
  try {
    await loadTopic(key);
    renderTopicList();
    renderQuestions();
  } catch (e) {
    toast(`Failed to load ${key}: ${e.message}`, "error");
  }
}

function nextQuestionId(questions) {
  return questions.reduce((max, q) => Math.max(max, q.id || 0), 0) + 1;
}

function openQuestionModal(id) {
  const t = state.topics[state.currentTopic];
  if (!t) return;
  state.editingQuestionId = id;
  const q =
    id == null
      ? { question: "", options: ["", "", "", ""], correctIndex: 0, explanation: "", difficulty: "easy" }
      : t.questions.find((q) => q.id === id);
  if (!q) return;
  const form = $("#question-form");
  form.question.value = q.question;
  form.option0.value = q.options[0] || "";
  form.option1.value = q.options[1] || "";
  form.option2.value = q.options[2] || "";
  form.option3.value = q.options[3] || "";
  form.correctIndex.value = String(q.correctIndex);
  form.difficulty.value = q.difficulty || "easy";
  form.explanation.value = q.explanation || "";
  $("#question-modal-title").textContent = id == null ? "Add question" : `Edit question #${id}`;
  show($("#question-modal"));
}

function closeQuestionModal() {
  hide($("#question-modal"));
  state.editingQuestionId = null;
}

function saveQuestionFromForm(form) {
  const t = state.topics[state.currentTopic];
  if (!t) return;
  const payload = {
    question: form.question.value.trim(),
    options: [
      form.option0.value.trim(),
      form.option1.value.trim(),
      form.option2.value.trim(),
      form.option3.value.trim(),
    ],
    correctIndex: Number(form.correctIndex.value),
    explanation: form.explanation.value.trim(),
    difficulty: form.difficulty.value,
  };
  if (state.editingQuestionId == null) {
    const id = nextQuestionId(t.questions);
    t.questions.push({ id, ...payload });
  } else {
    const idx = t.questions.findIndex((q) => q.id === state.editingQuestionId);
    if (idx !== -1) t.questions[idx] = { id: state.editingQuestionId, ...payload };
  }
  markDirty(state.currentTopic);
  renderQuestions();
  closeQuestionModal();
}

// ---------- Category add/edit ----------
function openCategoryModal(key) {
  // key === null → adding a brand-new category (and its topic shell);
  // key === a string → editing an existing category's metadata.
  state.categoryModalMode = key == null ? "add" : "edit";
  state.editingCategoryId = key;

  const form = $("#category-form");
  const idRow = $("#category-id-row");
  const meta = key == null ? {} : state.categories[key] || {};

  if (key == null) {
    show(idRow);
    form.topicId.disabled = false;
    form.topicId.value = "";
    $("#category-modal-title").textContent = "Add category";
  } else {
    hide(idRow);
    form.topicId.value = key;
    $("#category-modal-title").textContent = `Edit category: ${key}`;
  }
  form.name.value = meta.name || "";
  form.icon.value = meta.icon || "";
  form.tagline.value = meta.tagline || "";
  form.color.value = meta.color || "";
  form.colorPicker.value = meta.color || "#006AA7";
  show($("#category-modal"));
}

function closeCategoryModal() {
  hide($("#category-modal"));
  state.categoryModalMode = null;
  state.editingCategoryId = null;
}

function saveCategoryFromForm(form) {
  const meta = cleanCategoryMeta({
    name: form.name.value.trim(),
    icon: form.icon.value.trim(),
    tagline: form.tagline.value.trim(),
    color: (form.color.value || form.colorPicker.value || "").trim(),
  });

  if (!meta.name || !meta.icon) {
    toast("Name and icon are required.", "error");
    return;
  }

  if (state.categoryModalMode === "add") {
    const id = form.topicId.value.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(id)) {
      toast("Topic ID must be lowercase letters, numbers, and dashes only.", "error");
      return;
    }
    if (state.manifest.topics[id] || state.topics[id]) {
      toast(`Topic "${id}" already exists.`, "error");
      return;
    }
    state.categories[id] = meta;
    // originalJson: null (nothing to diff against — this file doesn't exist
    // on GitHub yet) and dirty: true unconditionally, since "no questions
    // yet" is itself the pending change (there's nothing published to match).
    state.topics[id] = { questions: [], sha: null, dirty: true, originalJson: null, isNew: true };
    markCategoriesDirty();
    state.currentTopic = id;
    toast(`Added "${id}". Add at least one question before publishing.`);
  } else {
    state.categories[state.editingCategoryId] = meta;
    markCategoriesDirty();
    toast(`Updated category "${state.editingCategoryId}".`);
  }

  renderTopicList();
  renderQuestions();
  renderDirtyState();
  closeCategoryModal();
}

function deleteQuestion(id) {
  const t = state.topics[state.currentTopic];
  if (!t) return;
  if (!confirm(`Delete question #${id}?`)) return;
  t.questions = t.questions.filter((q) => q.id !== id);
  markDirty(state.currentTopic);
  renderQuestions();
}

function discardChanges() {
  const dirty = dirtyTopics();
  if (!dirty.length && !state.categoriesDirty) return;
  const labels = [...dirty, state.categoriesDirty ? "categories.json" : null].filter(Boolean);
  if (!confirm(`Discard unpublished changes in ${labels.join(", ")}?`)) return;

  // A brand-new topic has nothing published to revert to — drop it entirely,
  // including the category entry that was added alongside it.
  const droppedCurrent = dirty.includes(state.currentTopic) && state.topics[state.currentTopic]?.isNew;

  for (const key of dirty) {
    const wasNew = state.topics[key]?.isNew;
    delete state.topics[key];
    if (wasNew) delete state.categories[key];
  }
  if (state.categoriesDirty) {
    state.categories = JSON.parse(state.categoriesOriginalJson);
    state.categoriesDirty = false; // just restored verbatim from the original
  }

  if (droppedCurrent) {
    state.currentTopic = null;
    renderTopicList();
    renderQuestions();
  } else if (state.currentTopic && !state.topics[state.currentTopic] && state.manifest.topics[state.currentTopic]) {
    selectTopic(state.currentTopic);
  } else {
    renderTopicList();
    renderQuestions();
  }
  renderDirtyState();
}

// ---------- Publish ----------
function openPublishModal() {
  const dirty = dirtyTopics();
  if (!dirty.length && !state.categoriesDirty) return;

  const empty = dirty.filter((key) => state.topics[key].isNew && state.topics[key].questions.length === 0);
  if (empty.length) {
    toast(`Add at least one question to ${empty.join(", ")} before publishing.`, "error");
    return;
  }

  $("#publish-repo").textContent = `${CONFIG.owner}/${CONFIG.repo}@${CONFIG.branch}`;
  const summary = $("#publish-summary");
  summary.innerHTML = "";
  for (const key of dirty) {
    const t = state.topics[key];
    const oldV = Number(state.manifest.topics[key]) || 0;
    const versionLabel = t.isNew ? `new → v1` : `v${oldV} → v${oldV + 1}`;
    summary.appendChild(
      el("li", {}, `${key}.json${t.isNew ? " (new)" : ""} + manifest (${key}: ${versionLabel})`),
    );
  }
  if (state.categoriesDirty) {
    summary.appendChild(el("li", {}, `categories.json${state.categoriesSha ? "" : " (new)"}`));
  }
  // Only topic-file changes need a manifest version bump (that's what
  // clients compare against); categories.json is fetched independently.
  if (dirty.length) {
    const totalV = Number(state.manifest.version) || 0;
    summary.appendChild(el("li", {}, `manifest version: v${totalV} → v${totalV + 1}`));
  }
  $("#publish-message").value =
    dirty.length ? `Update ${dirty.join(", ")}` : "Update categories";
  $("#publish-status").textContent = "";
  show($("#publish-modal"));
}

async function publish() {
  const dirty = dirtyTopics();
  if (!dirty.length && !state.categoriesDirty) return;
  const msg = $("#publish-message").value.trim() || (dirty.length ? `Update ${dirty.join(", ")}` : "Update categories");
  const statusEl = $("#publish-status");
  const confirmBtn = $("#publish-confirm-btn");
  confirmBtn.disabled = true;

  try {
    // 1) Push each dirty topic file (existing edits and brand-new topics alike —
    // a new topic's `sha` is null, so putContents creates rather than updates).
    for (const key of dirty) {
      statusEl.textContent = `Committing ${key}.json…`;
      const t = state.topics[key];
      const content = serializeQuestions(t.questions);
      const res = await gh.putContents(`${key}.json`, {
        message: `${msg} (${key})`,
        content: b64encode(content),
        sha: t.sha,
      });
      t.sha = res.content.sha;
      t.originalJson = content;
      t.dirty = false;
      t.isNew = false;
    }

    // 2) Push categories.json, if its map changed — independent of manifest
    // versioning, and done before the manifest so a topic id the manifest is
    // about to reference already has metadata available.
    if (state.categoriesDirty) {
      statusEl.textContent = "Committing categories.json…";
      const content = serializeCategories(state.categories);
      const res = await gh.putContents(CONFIG.categoriesPath, {
        message: `${msg} (categories.json)`,
        content: b64encode(content),
        sha: state.categoriesSha,
      });
      state.categoriesSha = res.content.sha;
      state.categoriesOriginalJson = content;
      state.categoriesDirty = false;
    }

    // 3) Bump versions and push manifest — last, so clients never see a
    // version bump pointing at data that isn't yet uploaded. Only needed
    // when a topic file actually changed; categories.json alone doesn't
    // require a manifest bump (clients re-fetch it unconditionally).
    if (dirty.length) {
      statusEl.textContent = "Updating manifest…";
      const m = state.manifest;
      m.version = String((Number(m.version) || 0) + 1);
      for (const key of dirty) {
        // Number(undefined) is NaN, `|| 0` turns that into 0, so a brand-new
        // topic id (not yet in m.topics) naturally starts at "1" here too.
        m.topics[key] = String((Number(m.topics[key]) || 0) + 1);
      }
      const manifestContent = JSON.stringify(m, null, 2) + "\n";
      const mRes = await gh.putContents(CONFIG.manifestPath, {
        message: `${msg} (manifest v${m.version})`,
        content: b64encode(manifestContent),
        sha: state.manifestSha,
      });
      state.manifestSha = mRes.content.sha;
    }

    statusEl.textContent = "Done.";
    toast("Published.", "success");
    hide($("#publish-modal"));
    renderTopicList();
    renderQuestions();
    renderDirtyState();
  } catch (e) {
    statusEl.textContent = `Failed: ${e.message}`;
    toast(`Publish failed: ${e.message}`, "error");
  } finally {
    confirmBtn.disabled = false;
  }
}

// ---------- Sign in / out ----------
async function signIn() {
  if (CONFIG.clientId.startsWith("REPLACE_") || CONFIG.oauthProxy.includes("REPLACE_")) {
    toast("Configure clientId and oauthProxy in app.js first. See README.", "error");
    return;
  }
  try {
    const code = await oauth.startDeviceFlow();
    $("#device-code").textContent = code.user_code;
    $("#device-url").href = code.verification_uri;
    $("#device-url").textContent = code.verification_uri;
    $("#device-status").textContent = "Waiting for you to authorize…";
    show($("#device-modal"));
    const token = await oauth.pollForToken(code, (msg) => {
      $("#device-status").textContent = msg;
    });
    localStorage.setItem(TOKEN_KEY, token);
    state.token = token;
    hide($("#device-modal"));
    await afterSignIn();
  } catch (e) {
    $("#device-status").textContent = e.message;
    toast(`Sign-in failed: ${e.message}`, "error");
  }
}

function signOut() {
  localStorage.removeItem(TOKEN_KEY);
  state.token = null;
  state.user = null;
  state.manifest = null;
  state.manifestSha = null;
  state.topics = {};
  state.categories = {};
  state.categoriesSha = null;
  state.categoriesOriginalJson = "";
  state.categoriesDirty = false;
  state.currentTopic = null;
  renderAuth();
}

async function afterSignIn() {
  try {
    state.user = await gh.me();
    renderAuth();
    await Promise.all([loadManifest(), loadCategories()]);
    renderTopicList();
    renderQuestions();
    renderDirtyState();
  } catch (e) {
    toast(`Failed to load repo: ${e.message}`, "error");
    if (String(e.message).startsWith("GitHub 401")) signOut();
  }
}

// ---------- Wire up ----------
function init() {
  renderAuth();

  $("#signin-btn").addEventListener("click", signIn);
  $("#signout-btn").addEventListener("click", signOut);

  $("#device-cancel-btn").addEventListener("click", () => hide($("#device-modal")));
  $("#copy-code-btn").addEventListener("click", () => {
    navigator.clipboard.writeText($("#device-code").textContent);
    toast("Code copied.");
  });

  $("#add-question-btn").addEventListener("click", () => openQuestionModal(null));
  $("#question-cancel-btn").addEventListener("click", closeQuestionModal);
  $("#question-form").addEventListener("submit", (e) => {
    e.preventDefault();
    saveQuestionFromForm(e.target);
  });

  $("#add-category-btn").addEventListener("click", () => openCategoryModal(null));
  $("#edit-category-btn").addEventListener("click", () => {
    if (state.currentTopic) openCategoryModal(state.currentTopic);
  });
  $("#category-cancel-btn").addEventListener("click", closeCategoryModal);
  $("#category-form").addEventListener("submit", (e) => {
    e.preventDefault();
    saveCategoryFromForm(e.target);
  });
  // Keep the color text input and the native color picker in sync either way.
  $("#category-form [name=colorPicker]").addEventListener("input", (e) => {
    $("#category-form [name=color]").value = e.target.value;
  });
  $("#category-form [name=color]").addEventListener("input", (e) => {
    if (/^#[0-9A-Fa-f]{6}$/.test(e.target.value)) {
      $("#category-form [name=colorPicker]").value = e.target.value;
    }
  });

  $("#publish-btn").addEventListener("click", openPublishModal);
  $("#publish-cancel-btn").addEventListener("click", () => hide($("#publish-modal")));
  $("#publish-confirm-btn").addEventListener("click", publish);
  $("#discard-btn").addEventListener("click", discardChanges);

  // Close modal when clicking its backdrop.
  $$(".modal").forEach((modal) => {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) hide(modal);
    });
  });

  if (state.token) afterSignIn();
}

init();
