/* ==========================================================================
   MindMap Studio — Application Logic & Telegram Account Cloud Persistence
   ========================================================================== */

(function () {
  "use strict";

  // --------------------------------------------------------------------------
  // 1. TELEGRAM WEBAPP & UTF-8 SAFE CLOUD STORAGE (PERSISTS ACROSS CODE UPDATES)
  // --------------------------------------------------------------------------
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
    if (tg.isVersionAtLeast && tg.isVersionAtLeast("7.7")) tg.disableVerticalSwipes();
  }

  // Fixed storage namespace bound to Telegram User + Bot (never tied to code URL)
  const ACCOUNT_KEY_PREFIX = "mm_acc_v1_";
  const MAX_CHUNK_BYTES = 3500; // Telegram CloudStorage limit is 4096 bytes per item
  const textEncoder = new TextEncoder();

  const PALETTE = {
    emerald: { hex: "#10b981", soft: "rgba(16, 185, 129, 0.16)" },
    sky:     { hex: "#38bdf8", soft: "rgba(56, 189, 248, 0.16)" },
    amber:   { hex: "#f59e0b", soft: "rgba(245, 158, 11, 0.16)" },
    violet:  { hex: "#a78bfa", soft: "rgba(167, 139, 250, 0.16)" },
    rose:    { hex: "#fb7185", soft: "rgba(251, 113, 133, 0.16)" }
  };

  function isCloudAvailable() {
    return !!(tg && tg.CloudStorage && tg.isVersionAtLeast && tg.isVersionAtLeast("6.9"));
  }

  function triggerHaptic(style = "light") {
    try {
      if (tg && tg.HapticFeedback) {
        tg.HapticFeedback.impactOccurred(style);
      }
    } catch (_) {}
  }

  function initAccountBadge() {
    const user = tg && tg.initDataUnsafe ? tg.initDataUnsafe.user : null;
    const nameEl = document.getElementById("userName");
    const avatarEl = document.getElementById("userAvatar");

    if (user) {
      const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "Telegram User";
      nameEl.textContent = user.username ? `${fullName} (@${user.username})` : fullName;
      const initials = (user.first_name ? user.first_name[0] : "T") + (user.last_name ? user.last_name[0] : "");
      avatarEl.textContent = initials.toUpperCase();
    } else {
      nameEl.textContent = "Локальный режим (браузер)";
      avatarEl.textContent = "MM";
    }
  }

  function updateSyncIndicator(state, message) {
    const box = document.getElementById("syncStatus");
    const txt = document.getElementById("syncText");
    box.className = "sync-status " + state;
    txt.textContent = message;
  }

  function showToast(text) {
    const el = document.getElementById("toast");
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(window.__mmToastTimer);
    window.__mmToastTimer = setTimeout(() => el.classList.remove("show"), 2300);
  }

  // Split string strictly by UTF-8 byte length so Cyrillic/emojis never exceed 4096 bytes
  function splitIntoUtf8Chunks(str, maxBytes) {
    const chunks = [];
    let current = "";
    let currentBytes = 0;

    for (const char of str) {
      const charBytes = textEncoder.encode(char).length;
      if (currentBytes + charBytes > maxBytes) {
        chunks.push(current);
        current = char;
        currentBytes = charBytes;
      } else {
        current += char;
        currentBytes += charBytes;
      }
    }
    if (current.length > 0) {
      chunks.push(current);
    }
    return chunks;
  }

  function cloudSet(key, val) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; reject(new Error("CloudStorage write timeout")); }
      }, 6000);

      tg.CloudStorage.setItem(key, val, (err, ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(ok);
      });
    });
  }

  function cloudGet(keys) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; reject(new Error("CloudStorage read timeout")); }
      }, 6000);

      tg.CloudStorage.getItems(keys, (err, values) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(values || {});
      });
    });
  }

  function cloudRemove(keys) {
    return new Promise((resolve) => {
      if (!keys || !keys.length) return resolve();
      tg.CloudStorage.removeItems(keys, () => resolve());
    });
  }

  const LOCAL_KEY = ACCOUNT_KEY_PREFIX + "local_" + ((tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) || "browser");
  const META_KEY = ACCOUNT_KEY_PREFIX + "meta";
  let saveQueueTimer = null;
  let saveChain = Promise.resolve();
  let cloudReadOk = false; // не пишем в облако, пока не прочитали его

  const isValid = (p) => !!(p && Array.isArray(p.plans) && p.plans.length);
  function writeLocal(s) {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(s)); } catch (_) {}
  }
  function readLocal() {
    try { const p = JSON.parse(localStorage.getItem(LOCAL_KEY)); return isValid(p) ? p : null; } catch (_) { return null; }
  }

  function scheduleSave(stateObj, immediate = false) {
    stateObj.updatedAt = Date.now();
    writeLocal(stateObj);
    clearTimeout(saveQueueTimer);
    saveQueueTimer = setTimeout(() => persist(stateObj), immediate ? 0 : 600);
  }

  // Записи идут строго по очереди, чтобы не перемешаться
  function persist(stateObj) {
    saveQueueTimer = null;
    saveChain = saveChain.then(() => persistToTelegramAccount(stateObj));
    return saveChain;
  }

  const chunkKeys = (meta) => Array.from({ length: meta.chunks }, (_, i) => ACCOUNT_KEY_PREFIX + (meta.slot || "c") + i);

  async function readMeta() {
    const res = await cloudGet([META_KEY]);
    return res[META_KEY] ? JSON.parse(res[META_KEY]) : null;
  }

  async function persistToTelegramAccount(stateObj) {
    if (!isCloudAvailable()) return updateSyncIndicator("local", "Сохранено только на этом устройстве");
    if (!cloudReadOk) return updateSyncIndicator("local", "Нет облака · перезапусти приложение");
    updateSyncIndicator("syncing", "Сохранение...");
    try {
      const chunks = splitIntoUtf8Chunks(JSON.stringify(stateObj), MAX_CHUNK_BYTES);
      const prev = await readMeta();
      // Пишем в запасной слот: при обрыве старая копия остаётся целой
      const meta = { chunks: chunks.length, slot: prev && prev.slot === "a" ? "b" : "a", savedAt: Date.now() };
      const keys = chunkKeys(meta);
      await Promise.all(chunks.map((c, i) => cloudSet(keys[i], c)));
      await cloudSet(META_KEY, JSON.stringify(meta));
      if (prev) await cloudRemove(chunkKeys(prev));
      updateSyncIndicator("ok", "Сохранено в аккаунт · " + new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }));
    } catch (error) {
      console.error("CloudStorage save error:", error);
      updateSyncIndicator("local", "Ошибка облака · сохранено локально");
    }
  }

  async function loadFromTelegramAccount() {
    const local = readLocal();
    if (!isCloudAvailable()) {
      updateSyncIndicator("local", "Только на этом устройстве");
      return local || createInitialData();
    }
    let cloud = null;
    try {
      const meta = await readMeta();
      if (meta) {
        const keys = chunkKeys(meta);
        const map = await cloudGet(keys);
        if (keys.some((k) => !map[k])) throw new Error("Incomplete cloud data");
        cloud = JSON.parse(keys.map((k) => map[k]).join(""));
        if (!isValid(cloud)) throw new Error("Bad cloud data");
      }
      cloudReadOk = true;
    } catch (err) {
      console.warn("Cloud load error:", err);
      if (local) updateSyncIndicator("local", "Нет облака · локальная копия");
      return local;
    }
    if (local && (!cloud || (local.updatedAt || 0) > (cloud.updatedAt || 0))) {
      persist(local);
      return local;
    }
    if (cloud) {
      writeLocal(cloud);
      updateSyncIndicator("ok", "Синхронизировано с аккаунтом");
      return cloud;
    }
    const seed = createInitialData();
    persist(seed);
    return seed;
  }

  // --------------------------------------------------------------------------
  // 2. DEFAULT MIND MAP DATA
  // --------------------------------------------------------------------------
  function makeId() {
    return "n_" + Math.random().toString(36).slice(2, 10);
  }

  function createInitialData() {
    return {
      activePlanId: "plan_roadmap_1",
      plans: [
        {
          id: "plan_roadmap_1",
          title: "Фронтенд → Продажи → ИИ-продукт",
          branches: [
            {
              id: "br_foundation",
              title: "1. Фундамент (2–4 недели)",
              color: "emerald",
              tag: "База",
              summary: "Довести HTML/CSS до уверенной правки кода за нейросетями и сборки рабочих лендингов.",
              steps: [
                { text: "Разобраться с Flexbox, Grid и адаптацией под телефоны (@media)", done: false },
                { text: "Освоить быструю сборку черновиков в связке с ИИ (Cursor, v0, Bolt)", done: false },
                { text: "Научиться подключать кнопки WhatsApp/Telegram и выкладывать сайт в сеть", done: false }
              ],
              pitfall: "Не закапывайся в сложный JavaScript до первых продаж. Малому бизнесу на старте нужен быстрый и понятный сайт.",
              children: [
                {
                  id: "ch_html_css",
                  title: "База HTML и CSS",
                  color: "emerald",
                  tag: "Навык",
                  summary: "Умение читать сгенерированный код и руками чинить поехавшую верстку.",
                  steps: [
                    { text: "Собрать 2–3 учебных сайта с помощью ИИ и вручную поправить адаптив", done: false },
                    { text: "Научиться менять шрифты, цвета, отступы и картинки без поломки сетки", done: false }
                  ],
                  pitfall: "Попытка выучить все теги наизусть вместо практики на живых страницах."
                },
                {
                  id: "ch_ai_workflow",
                  title: "Связка с ИИ-инструментами",
                  color: "sky",
                  tag: "Скорость",
                  summary: "Нейросеть собирает структуру за минуты, ты доводишь дизайн и логику до идеала.",
                  steps: [
                    { text: "Генерировать первый экран и блоки через ИИ", done: false },
                    { text: "Проверять каждый сайт на экране смартфона перед показом клиенту", done: false }
                  ],
                  pitfall: "Отдавать сырой шаблон нейросети с выдуманными текстами и битыми кнопками."
                }
              ]
            },
            {
              id: "br_sales",
              title: "2. Этап 1: Сайты и клиенты",
              color: "sky",
              tag: "Продажи",
              summary: "Находить бизнесы без нормального сайта, собирать готовый прототип и закрывать первые сделки.",
              steps: [
                { text: "Отобрать 30 компаний в 2ГИС / Google Картах без сайта или со старым сайтом", done: false },
                { text: "Собрать демо-версию первого экрана под конкретный бизнес за 20 минут", done: false },
                { text: "Отправить ссылку в WhatsApp с коротким оффером и сделать уточняющий звонок", done: false }
              ],
              pitfall: "Холодный обзвон вслепую без готового примера («Здравствуйте, вам нужен сайт?»).",
              children: [
                {
                  id: "ch_demo_hook",
                  title: "Метод «Готового демо»",
                  color: "emerald",
                  tag: "Конверсия",
                  summary: "Владелец сразу видит свой будущий сайт с названием компании и услугами.",
                  steps: [
                    { text: "Подставить название, услуги и адрес из карточки компании в 2ГИС", done: false },
                    { text: "Сделать короткий звонок через 1–2 часа после отправки ссылки", done: false }
                  ],
                  pitfall: "Делать целый многостраничный сайт бесплатно до предоплаты."
                },
                {
                  id: "ch_pain_db",
                  title: "База реальных болей",
                  color: "violet",
                  tag: "Аналитика",
                  summary: "Записывать повторяющиеся запросы клиентов — это готовое ТЗ для будущего ИИ-сервиса.",
                  steps: [
                    { text: "Фиксировать после каждого заказа, какие блоки просят чаще всего", done: false },
                    { text: "Сохранять лучшие конверсионные шаблоны под выбранную нишу", done: false }
                  ],
                  pitfall: "Браться за абсолютно разные сферы вместо фокуса на 1–2 понятных нишах."
                }
              ]
            },
            {
              id: "br_ai_product",
              title: "3. Этап 2: Нишевый ИИ-продукт",
              color: "amber",
              tag: "Масштаб",
              summary: "Автоматизация отработанного процесса: сервис сам собирает готовый сайт под узкую нишу.",
              steps: [
                { text: "Выбрать 1–2 ниши (например, автосервисы или бьюти-студии)", done: false },
                { text: "Связать форму ввода данных о бизнесе с ИИ-генерацией текстов и выверенными шаблонами", done: false },
                { text: "Запустить бесплатный предпросмотр и оплату за публикацию и свой домен", done: false }
              ],
              pitfall: "Попытка сделать универсальный конструктор «для всех» и конкурировать с Wix/Framer.",
              children: []
            },
            {
              id: "br_mindset",
              title: "4. Защита от выгорания",
              color: "violet",
              tag: "Фокус",
              summary: "Спокойный темп без сравнения своего старта с чужими рекламными роликами.",
              steps: [
                { text: "Ограничить витринные рилсы в соцсетях и уделять 45–60 минут в день практике", done: false },
                { text: "Считать прогресс по воронке действий: 30 демо → 6 диалогов → 1–2 клиента", done: false }
              ],
              pitfall: "Оценивать свои шансы по чужим идеальным 10-секундным видео.",
              children: []
            }
          ]
        }
      ]
    };
  }

  // --------------------------------------------------------------------------
  // 3. STATE, CANVAS PAN/ZOOM & SVG BEZIER RENDERER
  // --------------------------------------------------------------------------
  let state = null;
  let selectedId = null;
  let currentView = "canvas"; // "canvas" | "list"
  const collapsedSet = new Set();

  // Масштаб: порог отдаления 4,5%
  const MIN_SCALE = 0.045;
  const MAX_SCALE = 1.65;
  const clampScale = (s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

  // Canvas transform state
  const viewTransform = {
    x: 24,
    y: 24,
    scale: 1,
    isDragging: false,
    startX: 0,
    startY: 0,
    moved: false
  };

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getActivePlan() {
    if (!state || !state.plans.length) return null;
    let plan = state.plans.find((p) => p.id === state.activePlanId);
    if (!plan) {
      plan = state.plans[0];
      state.activePlanId = plan.id;
    }
    return plan;
  }

  function findNode(plan, id) {
    if (!plan || !id) return null;
    for (let i = 0; i < plan.branches.length; i++) {
      const b = plan.branches[i];
      if (b.id === id) return { node: b, parent: null, index: i };
      if (b.children) {
        for (let j = 0; j < b.children.length; j++) {
          if (b.children[j].id === id) {
            return { node: b.children[j], parent: b, index: j };
          }
        }
      }
    }
    return null;
  }

  function calcPlanProgress(plan) {
    let total = 0;
    let done = 0;
    if (!plan) return { total, done, pct: 0 };

    const count = (n) => {
      (n.steps || []).forEach((s) => {
        total++;
        if (s.done) done++;
      });
    };

    plan.branches.forEach((b) => {
      count(b);
      (b.children || []).forEach(count);
    });

    return { total, done, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function applyCanvasTransform() {
    const stage = document.getElementById("canvasStage");
    stage.style.transform = `translate(${viewTransform.x}px, ${viewTransform.y}px) scale(${viewTransform.scale})`;
    document.getElementById("zoomReadout").textContent = (viewTransform.scale * 100).toFixed(viewTransform.scale < 0.1 ? 1 : 0).replace(".", ",") + "%";
  }

  function centerCanvasView() {
    const viewport = document.getElementById("canvasViewport");
    const rootEl = document.querySelector(".root-node");
    if (!viewport || !rootEl) return;

    const vpRect = viewport.getBoundingClientRect();
    viewTransform.scale = window.innerWidth < 640 ? 0.78 : 0.92;
    viewTransform.x = 28;
    viewTransform.y = Math.max(24, (vpRect.height * 0.5) - (rootEl.offsetTop + rootEl.offsetHeight / 2) * viewTransform.scale);
    applyCanvasTransform();
  }

  function drawSvgConnectors() {
    const svg = document.getElementById("connectorsSvg");
    const stage = document.getElementById("canvasStage");
    const rootEl = stage.querySelector(".root-node");
    if (!svg || !rootEl) return;

    svg.innerHTML = "";
    const plan = getActivePlan();
    if (!plan) return;

    const createCurve = (x1, y1, x2, y2, colorHex, highlighted) => {
      const dx = Math.abs(x2 - x1) * 0.52;
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      path.setAttribute("stroke", colorHex);
      path.setAttribute("class", "connector-path" + (highlighted ? " highlighted" : ""));
      svg.appendChild(path);
    };

    const rootRightX = rootEl.offsetLeft + rootEl.offsetWidth;
    const rootCenterY = rootEl.offsetTop + rootEl.offsetHeight / 2;

    plan.branches.forEach((branch) => {
      const branchEl = stage.querySelector(`[data-node-id="${branch.id}"]`);
      if (!branchEl) return;

      const palette = PALETTE[branch.color] || PALETTE.sky;
      const bLeftX = branchEl.offsetLeft;
      const bCenterY = branchEl.offsetTop + branchEl.offsetHeight / 2;
      const isBranchActive = selectedId === branch.id || (branch.children || []).some((c) => c.id === selectedId);

      createCurve(rootRightX, rootCenterY, bLeftX, bCenterY, palette.hex, isBranchActive);

      if (!collapsedSet.has(branch.id) && branch.children && branch.children.length) {
        const bRightX = branchEl.offsetLeft + branchEl.offsetWidth;
        branch.children.forEach((child) => {
          const childEl = stage.querySelector(`[data-node-id="${child.id}"]`);
          if (!childEl) return;
          const childPalette = PALETTE[child.color] || palette;
          const cLeftX = childEl.offsetLeft;
          const cCenterY = childEl.offsetTop + childEl.offsetHeight / 2;
          createCurve(bRightX, bCenterY, cLeftX, cCenterY, childPalette.hex, selectedId === child.id);
        });
      }
    });
  }

  function buildNodeCardElement(node, isRootBranch) {
    const palette = PALETTE[node.color] || PALETTE.sky;
    const steps = node.steps || [];
    const doneCount = steps.filter((s) => s.done).length;
    const allDone = steps.length > 0 && doneCount === steps.length;
    const hasKids = isRootBranch && node.children && node.children.length > 0;
    const isCollapsed = collapsedSet.has(node.id);

    const card = document.createElement("div");
    card.className = "mm-node" + (selectedId === node.id ? " selected" : "");
    card.dataset.nodeId = node.id;
    card.style.setProperty("--node-accent", palette.hex);
    card.style.setProperty("--node-soft", palette.soft);

    card.innerHTML = `
      <div class="mm-node-top">
        <span class="mm-tag">${esc(node.tag || "Этап")}</span>
        ${steps.length ? `<span class="mm-step-pill ${allDone ? "complete" : ""}">${doneCount}/${steps.length} ✓</span>` : ""}
      </div>
      <div class="mm-node-title">${esc(node.title)}</div>
      ${node.summary ? `<div class="mm-node-desc">${esc(node.summary)}</div>` : ""}
      <div class="mm-node-footer">
        ${isRootBranch ? `<button type="button" class="node-chip-btn" data-action="add-child">+ Подветка</button>` : `<span></span>`}
        ${hasKids ? `<button type="button" class="node-chip-btn" data-action="toggle-kids">${isCollapsed ? `Развернуть (${node.children.length})` : "Свернуть"}</button>` : `<span style="font-size:0.7rem;color:var(--text-muted)">Открыть →</span>`}
      </div>
    `;

    card.addEventListener("click", (e) => {
      if (viewTransform.moved) return;
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        e.stopPropagation();
        const act = actionBtn.dataset.action;
        if (act === "add-child") {
          openNodeModal("addChild", node);
        } else if (act === "toggle-kids") {
          triggerHaptic("light");
          if (collapsedSet.has(node.id)) collapsedSet.delete(node.id);
          else collapsedSet.add(node.id);
          renderAll();
        }
        return;
      }

      triggerHaptic("light");
      selectedId = node.id;
      renderAll();
      openInspectorOnMobile();
    });

    return card;
  }

  function renderAll() {
    const plan = getActivePlan();
    if (!plan) return;

    if (plan.branches.length && !findNode(plan, selectedId)) {
      selectedId = plan.branches[0].id;
    }

    // 1. Render Plan Tabs
    const plansBar = document.getElementById("plansBar");
    plansBar.innerHTML = "";
    state.plans.forEach((p) => {
      const tab = document.createElement("button");
      tab.className = "plan-tab" + (p.id === plan.id ? " active" : "");
      tab.textContent = p.title;
      tab.onclick = () => {
        triggerHaptic("light");
        state.activePlanId = p.id;
        selectedId = p.branches[0] ? p.branches[0].id : null;
        renderAll();
        centerCanvasView();
        scheduleSave(state);
      };
      plansBar.appendChild(tab);
    });

    const newTab = document.createElement("button");
    newTab.className = "plan-tab";
    newTab.textContent = "+ Новая карта";
    newTab.onclick = () => openPlanModal("create");
    plansBar.appendChild(newTab);

    // 2. Render Progress
    const prog = calcPlanProgress(plan);
    document.getElementById("progressLabel").textContent = `${prog.done}/${prog.total} · ${prog.pct}%`;
    document.getElementById("progressFill").style.width = prog.pct + "%";

    // 3. Render Canvas Nodes
    const nodesLayer = document.getElementById("nodesLayer");
    nodesLayer.innerHTML = "";

    const rootNode = document.createElement("div");
    rootNode.className = "root-node";
    rootNode.innerHTML = `
      <div class="root-eyebrow">Ментальная карта</div>
      <div class="root-title">${esc(plan.title)}</div>
      <div class="root-actions">
        <span class="root-stat">Выполнено: ${prog.pct}%</span>
        <button type="button" class="btn btn-primary" style="padding:5px 10px;font-size:0.75rem;" id="btnRootAddBranch">+ Ветка</button>
      </div>
    `;
    rootNode.querySelector("#btnRootAddBranch").onclick = (e) => {
      e.stopPropagation();
      openNodeModal("addBranch");
    };
    nodesLayer.appendChild(rootNode);

    const branchesCol = document.createElement("div");
    branchesCol.className = "branches-column";

    plan.branches.forEach((branch) => {
      const row = document.createElement("div");
      row.className = "branch-row";

      const branchCard = buildNodeCardElement(branch, true);
      row.appendChild(branchCard);

      if (!collapsedSet.has(branch.id) && branch.children && branch.children.length) {
        const childrenCol = document.createElement("div");
        childrenCol.className = "children-column";
        branch.children.forEach((child) => {
          childrenCol.appendChild(buildNodeCardElement(child, false));
        });
        row.appendChild(childrenCol);
      }

      branchesCol.appendChild(row);
    });

    nodesLayer.appendChild(branchesCol);

    // Draw SVG Bezier curves after DOM layout settles
    requestAnimationFrame(drawSvgConnectors);

    // 4. Render Structured List View
    renderListView(plan);

    // 5. Render Inspector Drawer
    renderInspector(plan);
    renderToday();
  }

  function renderListView(plan) {
    const container = document.getElementById("listContainer");
    container.innerHTML = "";

    const topRow = document.createElement("div");
    topRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;";
    topRow.innerHTML = `
      <strong style="font-size:0.95rem;">${esc(plan.title)}</strong>
      <button class="btn btn-primary" id="btnListAddBranch">+ Ветка</button>
    `;
    topRow.querySelector("#btnListAddBranch").onclick = () => openNodeModal("addBranch");
    container.appendChild(topRow);

    plan.branches.forEach((branch) => {
      const wrap = document.createElement("div");
      wrap.className = "list-branch-card";
      wrap.appendChild(buildNodeCardElement(branch, true));

      if (!collapsedSet.has(branch.id) && branch.children && branch.children.length) {
        const sub = document.createElement("div");
        sub.className = "list-subnodes";
        branch.children.forEach((child) => {
          sub.appendChild(buildNodeCardElement(child, false));
        });
        wrap.appendChild(sub);
      }
      container.appendChild(wrap);
    });
  }

  function renderInspector(plan) {
    const body = document.getElementById("inspectorBody");
    const found = findNode(plan, selectedId);

    if (!found) {
      body.innerHTML = `<p style="color:var(--text-secondary);font-size:0.86rem;">Нажми на любой блок карты, чтобы открыть чек-лист шагов, отредактировать или добавить подветки.</p>`;
      return;
    }

    const { node, parent, index } = found;
    const palette = PALETTE[node.color] || PALETTE.sky;
    const isRootBranch = !parent;

    const stepsHtml = (node.steps && node.steps.length)
      ? node.steps.map((s, idx) => `
          <li class="step-row ${s.done ? "checked" : ""}" data-step="${idx}">
            <span class="step-checkbox">${s.done ? "✓" : ""}</span>
            <span class="step-text">${esc(s.text)}</span>
          </li>
        `).join("")
      : `<p style="color:var(--text-muted);font-size:0.82rem;margin-bottom:12px;">Шаги пока не добавлены.</p>`;

    body.innerHTML = `
      <div class="insp-header">
        <div class="insp-title">${esc(node.title)}</div>
        <span class="mm-tag" style="color:${palette.hex};background:${palette.soft};flex-shrink:0;">${esc(node.tag || "Этап")}</span>
      </div>
      <p class="insp-summary">${esc(node.summary || "Описание не заполнено.")}</p>

      <div class="section-heading">Чек-лист действий</div>
      <ul class="steps-list">${stepsHtml}</ul>

      ${node.pitfall ? `
        <div class="pitfall-alert">
          <strong>Главная ловушка</strong>
          <span>${esc(node.pitfall)}</span>
        </div>
      ` : ""}

      <div class="insp-actions">
        <button class="btn btn-primary" id="btnInspEdit">✎ Изменить</button>
        ${isRootBranch ? `<button class="btn" id="btnInspAddChild">+ Подветка</button>` : ""}
        <button class="btn btn-danger" id="btnInspDelete">Удалить</button>
      </div>
    `;

    body.querySelectorAll(".step-row").forEach((row) => {
      row.onclick = () => {
        const idx = Number(row.dataset.step);
        node.steps[idx].done = !node.steps[idx].done;
        triggerHaptic(node.steps[idx].done ? "medium" : "light");
        renderAll();
        scheduleSave(state);
      };
    });

    body.querySelector("#btnInspEdit").onclick = () => openNodeModal("edit", node);

    if (isRootBranch) {
      body.querySelector("#btnInspAddChild").onclick = () => openNodeModal("addChild", node);
    }

    body.querySelector("#btnInspDelete").onclick = () => {
      openConfirm(`Удалить узел «${node.title}»?`, () => {
        if (isRootBranch) {
          plan.branches.splice(index, 1);
        } else {
          parent.children.splice(index, 1);
        }
        selectedId = null;
        closeInspectorOnMobile();
        renderAll();
        scheduleSave(state, true);
        showToast("Узел удалён");
      });
    };
  }

  function openInspectorOnMobile() {
    if (window.innerWidth <= 840) {
      document.getElementById("inspectorDrawer").classList.add("open");
    }
  }

  function closeInspectorOnMobile() {
    document.getElementById("inspectorDrawer").classList.remove("open");
  }

  // --------------------------------------------------------------------------
  // 4. CANVAS PAN & ZOOM INTERACTIONS
  // --------------------------------------------------------------------------
  // Масштаб вокруг точки (по умолчанию — центр области карты)
  function zoomAt(factor, cx, cy) {
    const rect = document.getElementById("canvasViewport").getBoundingClientRect();
    const px = cx == null ? rect.width / 2 : cx - rect.left;
    const py = cy == null ? rect.height / 2 : cy - rect.top;
    const next = clampScale(viewTransform.scale * factor);
    const k = next / viewTransform.scale;
    viewTransform.x = px - (px - viewTransform.x) * k;
    viewTransform.y = py - (py - viewTransform.y) * k;
    viewTransform.scale = next;
    applyCanvasTransform();
  }

  function setupCanvasGestures() {
    const viewport = document.getElementById("canvasViewport");

    viewport.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".canvas-toolbar")) return;
      viewTransform.isDragging = true;
      viewTransform.moved = false;
      viewTransform.startX = e.clientX - viewTransform.x;
      viewTransform.startY = e.clientY - viewTransform.y;
    });

    window.addEventListener("pointermove", (e) => {
      if (!viewTransform.isDragging) return;
      const nextX = e.clientX - viewTransform.startX;
      const nextY = e.clientY - viewTransform.startY;
      if (Math.abs(nextX - viewTransform.x) > 4 || Math.abs(nextY - viewTransform.y) > 4) {
        viewTransform.moved = true;
      }
      viewTransform.x = nextX;
      viewTransform.y = nextY;
      applyCanvasTransform();
    });

    window.addEventListener("pointerup", () => {
      if (viewTransform.isDragging && !viewTransform.moved && window.innerWidth <= 840) {
        // Tapping empty canvas closes bottom inspector sheet
        closeInspectorOnMobile();
      }
      viewTransform.isDragging = false;
      setTimeout(() => { viewTransform.moved = false; }, 30);
    });

    viewport.addEventListener("wheel", (e) => {
      e.preventDefault();
      zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY);
    }, { passive: false });

    // Масштаб двумя пальцами
    const touches = new Map();
    let pinch = 0;
    const two = () => {
      const [a, b] = [...touches.values()];
      return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
    };
    viewport.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".canvas-toolbar")) return;
      touches.set(e.pointerId, e);
      if (touches.size === 2) {
        pinch = two().d;
        viewTransform.isDragging = false;
        viewTransform.moved = true;
      }
    });
    window.addEventListener("pointermove", (e) => {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, e);
      if (touches.size !== 2 || !pinch) return;
      const t = two();
      const rect = viewport.getBoundingClientRect();
      const scale = clampScale(viewTransform.scale * (t.d / pinch));
      const k = scale / viewTransform.scale;
      viewTransform.x = t.x - rect.left - (t.x - rect.left - viewTransform.x) * k;
      viewTransform.y = t.y - rect.top - (t.y - rect.top - viewTransform.y) * k;
      viewTransform.scale = scale;
      pinch = t.d;
      applyCanvasTransform();
    });
    window.addEventListener("pointerup", (e) => touches.delete(e.pointerId));
    window.addEventListener("pointercancel", (e) => {
      touches.delete(e.pointerId);
      viewTransform.isDragging = false;
    });

    document.getElementById("btnZoomIn").onclick = () => zoomAt(1.25);
    document.getElementById("zoomReadout").onclick = () => { triggerHaptic("light"); zoomAt(1 / viewTransform.scale); };

    document.getElementById("btnZoomOut").onclick = () => zoomAt(0.8);

    document.getElementById("btnCenterCanvas").onclick = () => {
      triggerHaptic("light");
      centerCanvasView();
    };

    document.getElementById("btnToggleCollapseAll").onclick = () => {
      const plan = getActivePlan();
      if (!plan) return;
      triggerHaptic("light");
      if (collapsedSet.size > 0) {
        collapsedSet.clear();
      } else {
        plan.branches.forEach((b) => {
          if (b.children && b.children.length) collapsedSet.add(b.id);
        });
      }
      renderAll();
    };

    window.addEventListener("resize", () => {
      requestAnimationFrame(drawSvgConnectors);
    });
  }

  // --------------------------------------------------------------------------
  // 5. MODALS & CRUD CONTROLLERS
  // --------------------------------------------------------------------------
  let nodeEditMode = "edit";
  let nodeEditTarget = null;
  let pickedColor = "emerald";

  function openModal(id) {
    document.getElementById(id).classList.add("open");
  }

  function closeModal(id) {
    document.getElementById(id).classList.remove("open");
  }

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.onclick = () => closeModal(btn.dataset.close);
  });

  document.querySelectorAll(".color-swatch").forEach((swatch) => {
    swatch.onclick = () => {
      document.querySelectorAll(".color-swatch").forEach((s) => s.classList.remove("active"));
      swatch.classList.add("active");
      pickedColor = swatch.dataset.color;
    };
  });

  function setSwatchColor(color) {
    pickedColor = PALETTE[color] ? color : "emerald";
    document.querySelectorAll(".color-swatch").forEach((s) => {
      s.classList.toggle("active", s.dataset.color === pickedColor);
    });
  }

  function openNodeModal(mode, target = null) {
    nodeEditMode = mode;
    nodeEditTarget = target;

    const titleHead = document.getElementById("nodeModalTitle");
    const fTitle = document.getElementById("fieldNodeTitle");
    const fTag = document.getElementById("fieldNodeTag");
    const fSummary = document.getElementById("fieldNodeSummary");
    const fSteps = document.getElementById("fieldNodeSteps");
    const fPitfall = document.getElementById("fieldNodePitfall");

    if (mode === "edit" && target) {
      titleHead.textContent = "Редактировать узел";
      fTitle.value = target.title || "";
      fTag.value = target.tag || "";
      fSummary.value = target.summary || "";
      fSteps.value = (target.steps || []).map((s) => s.text).join("\n");
      fPitfall.value = target.pitfall || "";
      setSwatchColor(target.color || "emerald");
    } else {
      titleHead.textContent = mode === "addChild" ? `Подветка для «${target.title}»` : "Новая ветка карты";
      fTitle.value = "";
      fTag.value = mode === "addChild" ? "Шаг" : "Этап";
      fSummary.value = "";
      fSteps.value = "";
      fPitfall.value = "";
      setSwatchColor(mode === "addChild" && target ? target.color : "emerald");
    }

    openModal("nodeModal");
  }

  document.getElementById("btnSaveNode").onclick = () => {
    const title = document.getElementById("fieldNodeTitle").value.trim();
    if (!title) {
      showToast("Введи название узла");
      return;
    }

    const tag = document.getElementById("fieldNodeTag").value.trim() || "Этап";
    const summary = document.getElementById("fieldNodeSummary").value.trim();
    const pitfall = document.getElementById("fieldNodePitfall").value.trim();
    const stepLines = document.getElementById("fieldNodeSteps").value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    const plan = getActivePlan();

    if (nodeEditMode === "edit" && nodeEditTarget) {
      const prevSteps = nodeEditTarget.steps || [];
      nodeEditTarget.title = title;
      nodeEditTarget.color = pickedColor;
      nodeEditTarget.tag = tag;
      nodeEditTarget.summary = summary;
      nodeEditTarget.pitfall = pitfall;
      nodeEditTarget.steps = stepLines.map((text) => {
        const match = prevSteps.find((s) => s.text === text);
        return { text, done: match ? match.done : false };
      });
    } else if (nodeEditMode === "addBranch") {
      const newId = makeId();
      plan.branches.push({
        id: newId,
        title,
        color: pickedColor,
        tag,
        summary,
        steps: stepLines.map((text) => ({ text, done: false })),
        pitfall,
        children: []
      });
      selectedId = newId;
    } else if (nodeEditMode === "addChild" && nodeEditTarget) {
      const newId = makeId();
      if (!nodeEditTarget.children) nodeEditTarget.children = [];
      nodeEditTarget.children.push({
        id: newId,
        title,
        color: pickedColor,
        tag,
        summary,
        steps: stepLines.map((text) => ({ text, done: false })),
        pitfall
      });
      collapsedSet.delete(nodeEditTarget.id);
      selectedId = newId;
    }

    closeModal("nodeModal");
    triggerHaptic("medium");
    renderAll();
    scheduleSave(state, true);
    showToast("Сохранено");
  };

  // Plan Create / Rename / Delete
  let planMode = "create";
  function openPlanModal(mode) {
    planMode = mode;
    const plan = getActivePlan();
    document.getElementById("planModalTitle").textContent = mode === "rename" ? "Переименовать карту" : "Новая ментальная карта";
    document.getElementById("fieldPlanTitle").value = mode === "rename" && plan ? plan.title : "";
    openModal("planModal");
  }

  document.getElementById("btnRenamePlan").onclick = () => openPlanModal("rename");

  document.getElementById("btnSavePlan").onclick = () => {
    const name = document.getElementById("fieldPlanTitle").value.trim();
    if (!name) {
      showToast("Введи название карты");
      return;
    }

    if (planMode === "rename") {
      const plan = getActivePlan();
      plan.title = name;
    } else {
      const newPlanId = makeId();
      const firstBranchId = makeId();
      state.plans.push({
        id: newPlanId,
        title: name,
        branches: [
          {
            id: firstBranchId,
            title: "1. Первый этап",
            color: "emerald",
            tag: "Старт",
            summary: "Опиши главный результат первого этапа.",
            steps: [{ text: "Выполнить первый шаг", done: false }],
            pitfall: "Не откладывай запуск на потом.",
            children: []
          }
        ]
      });
      state.activePlanId = newPlanId;
      selectedId = firstBranchId;
    }

    closeModal("planModal");
    renderAll();
    centerCanvasView();
    scheduleSave(state, true);
    showToast("Карта сохранена");
  };

  document.getElementById("btnDeletePlan").onclick = () => {
    if (state.plans.length <= 1) {
      showToast("Нельзя удалить последнюю карту");
      return;
    }
    const plan = getActivePlan();
    openConfirm(`Удалить ментальную карту «${plan.title}» целиком?`, () => {
      state.plans = state.plans.filter((p) => p.id !== plan.id);
      state.activePlanId = state.plans[0].id;
      selectedId = null;
      renderAll();
      centerCanvasView();
      scheduleSave(state, true);
      showToast("Карта удалена");
    });
  };

  // Confirm Dialog
  let onConfirmFn = null;
  function openConfirm(text, callback) {
    document.getElementById("confirmMsg").textContent = text;
    onConfirmFn = callback;
    openModal("confirmModal");
  }

  document.getElementById("btnConfirmAction").onclick = () => {
    closeModal("confirmModal");
    if (onConfirmFn) onConfirmFn();
  };

  // --------------------------------------------------------------------------
  // 6. AI PROMPT & JSON IMPORT/EXPORT
  // --------------------------------------------------------------------------
  document.getElementById("btnOpenAi").onclick = () => {
    document.getElementById("fieldAiJson").value = "";
    openModal("aiModal");
  };

  document.getElementById("btnCopyAiPrompt").onclick = async () => {
    const goal = document.getElementById("fieldAiGoal").value.trim() || "Запуск нишевого ИИ-продукта и поиск первых клиентов";
    const prompt = `Составь подробный план и ментальную карту по цели: "${goal}".
Верни ответ СТРОГО в виде валидного JSON без пояснений и без markdown-тегов, по схеме:
{
  "title": "Короткое название карты",
  "branches": [
    {
      "title": "1. Название этапа",
      "color": "emerald",
      "tag": "Этап 1",
      "summary": "Суть этапа",
      "steps": ["Шаг 1", "Шаг 2"],
      "pitfall": "Главная ловушка",
      "children": [
        {
          "title": "Подпункт",
          "color": "sky",
          "tag": "Деталь",
          "summary": "Описание",
          "steps": ["Действие 1", "Действие 2"],
          "pitfall": "Риск"
        }
      ]
    }
  ]
}
Доступные цвета color: "emerald", "sky", "amber", "violet", "rose".`;

    try {
      await navigator.clipboard.writeText(prompt);
      showToast("Промпт скопирован! Вставь его в ИИ");
    } catch (_) {
      document.getElementById("fieldAiJson").value = prompt;
      showToast("Скопируй промпт из поля ниже");
    }
  };

  document.getElementById("btnExportJson").onclick = async () => {
    const plan = getActivePlan();
    const exported = JSON.stringify(plan, null, 2);
    document.getElementById("fieldAiJson").value = exported;
    try {
      await navigator.clipboard.writeText(exported);
      showToast("JSON карты скопирован");
    } catch (_) {}
  };

  document.getElementById("btnImportJson").onclick = () => {
    let raw = document.getElementById("fieldAiJson").value.trim();
    if (!raw) {
      showToast("Вставь JSON ответ от ИИ");
      return;
    }
    raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    try {
      const data = JSON.parse(raw);
      if (!data.title || !Array.isArray(data.branches) || !data.branches.length) {
        throw new Error("Invalid format");
      }

      const normSteps = (arr) =>
        Array.isArray(arr)
          ? arr.map((s) => (typeof s === "string" ? { text: s, done: false } : { text: String(s.text || ""), done: !!s.done }))
          : [];

      const newPlanId = makeId();
      const branches = data.branches.map((b) => ({
        id: makeId(),
        title: String(b.title || "Этап"),
        color: PALETTE[b.color] ? b.color : "emerald",
        tag: String(b.tag || "Этап"),
        summary: String(b.summary || ""),
        steps: normSteps(b.steps),
        pitfall: String(b.pitfall || ""),
        children: Array.isArray(b.children)
          ? b.children.map((c) => ({
              id: makeId(),
              title: String(c.title || "Подветка"),
              color: PALETTE[c.color] ? c.color : "sky",
              tag: String(c.tag || "Шаг"),
              summary: String(c.summary || ""),
              steps: normSteps(c.steps),
              pitfall: String(c.pitfall || "")
            }))
          : []
      }));

      state.plans.push({
        id: newPlanId,
        title: String(data.title),
        branches
      });
      state.activePlanId = newPlanId;
      selectedId = branches[0].id;

      closeModal("aiModal");
      triggerHaptic("medium");
      renderAll();
      centerCanvasView();
      scheduleSave(state, true);
      showToast("Карта построена и сохранена в аккаунт!");
    } catch (_) {
      showToast("Ошибка в JSON. Проверь текст от нейросети");
    }
  };

  // Переключение экранов
  const VIEWS = { canvas: ["btnViewCanvas", "canvasViewport"], list: ["btnViewList", "listViewport"], today: ["btnViewToday", "todayViewport"] };
  Object.keys(VIEWS).forEach((name) => {
    document.getElementById(VIEWS[name][0]).onclick = () => {
      currentView = name;
      Object.entries(VIEWS).forEach(([key, [btn, box]]) => {
        document.getElementById(btn).classList.toggle("active", key === name);
        document.getElementById(box).classList.toggle("hidden", key !== name);
      });
      closeInspectorOnMobile();
      if (name === "canvas") requestAnimationFrame(drawSvgConnectors);
      if (name === "today") renderToday();
    };
  });

  // Планер дня
  let dayOffset = 0;
  const PRIO = { high: "Высокий", normal: "Обычный", low: "Низкий" };
  const pad2 = (n) => String(n).padStart(2, "0");
  function dayDate(offset) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return d;
  }
  const dayKey = (d) => [d.getFullYear(), pad2(d.getMonth() + 1), pad2(d.getDate())].join("-");

  function endTime(start, dur) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(start || "");
    if (!m || !dur) return "";
    const t = (Number(m[1]) * 60 + Number(m[2]) + dur) % 1440;
    return pad2(Math.floor(t / 60)) + ":" + pad2(t % 60);
  }
  function fmtDur(d) {
    const h = Math.floor(d / 60), m = d % 60;
    return (h ? h + " ч" : "") + (h && m ? " " : "") + (m ? m + " мин" : "");
  }
  // Приводит и старые задачи {text, done}, и новые к единому виду
  function normTask(t) {
    const dur = Math.round(Number(t.duration));
    return {
      id: t.id || makeId(),
      title: String(t.title != null ? t.title : t.text || ""),
      start: /^\d{1,2}:\d{2}$/.test(t.start || "") ? t.start : "",
      duration: dur > 0 ? Math.min(1440, dur) : 0,
      note: String(t.note || ""),
      priority: PRIO[t.priority] ? t.priority : "normal",
      done: !!t.done
    };
  }
  function dayTasks(key) {
    if (!state.days) state.days = {};
    const list = (state.days[key] || []).map(normTask);
    state.days[key] = list;
    return list;
  }

  // --- карточка задачи (создание / редактирование / удаление)
  let taskCtx = null;
  const $ = (id) => document.getElementById(id);
  function openTaskModal(key, id) {
    const t = id ? dayTasks(key).find((x) => x.id === id) : null;
    taskCtx = { key, id: t ? t.id : null };
    $("taskModalTitle").textContent = t ? "Редактировать задачу" : "Новая задача";
    $("fieldTaskTitle").value = t ? t.title : "";
    $("fieldTaskStart").value = t ? t.start : "";
    $("fieldTaskDuration").value = t && t.duration ? t.duration : "";
    $("fieldTaskPriority").value = t ? t.priority : "normal";
    $("fieldTaskNote").value = t ? t.note : "";
    $("fieldTaskDone").checked = !!(t && t.done);
    $("btnDeleteTask").style.display = t ? "" : "none";
    openModal("taskModal");
  }
  function askRemoveTask(key, id) {
    const t = dayTasks(key).find((x) => x.id === id);
    if (!t) return;
    openConfirm("Удалить задачу «" + t.title + "»?", () => {
      state.days[key] = dayTasks(key).filter((x) => x.id !== id);
      renderToday();
      scheduleSave(state, true);
      showToast("Задача удалена");
    });
  }
  $("btnSaveTask").onclick = () => {
    if (!taskCtx) return;
    const title = $("fieldTaskTitle").value.trim();
    if (!title) return showToast("Введи название задачи");
    const data = {
      title,
      start: $("fieldTaskStart").value,
      duration: $("fieldTaskDuration").value,
      note: $("fieldTaskNote").value.trim(),
      priority: $("fieldTaskPriority").value,
      done: $("fieldTaskDone").checked
    };
    const list = dayTasks(taskCtx.key);
    const cur = taskCtx.id && list.find((x) => x.id === taskCtx.id);
    if (cur) Object.assign(cur, normTask(Object.assign({}, cur, data)));
    else list.push(normTask(data));
    closeModal("taskModal");
    triggerHaptic("medium");
    renderToday();
    scheduleSave(state, true);
    showToast("Сохранено");
  };
  $("btnDeleteTask").onclick = () => {
    if (!taskCtx || !taskCtx.id) return;
    closeModal("taskModal");
    askRemoveTask(taskCtx.key, taskCtx.id);
  };

  // --- перетаскивание: pointer events, работает и пальцем, и мышью
  function enableTaskDrag(ul, key) {
    if (!ul) return;
    const scroller = $("todayViewport");
    ul.querySelectorAll("[data-drag]").forEach((handle) => {
      handle.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
        const row = handle.closest(".task-row");
        let y = e.clientY, raf = 0;
        row.classList.add("dragging");
        document.body.classList.add("is-dragging");
        triggerHaptic("medium");

        const reorder = () => {
          const next = [...ul.querySelectorAll(".task-row:not(.dragging)")].find((r) => {
            const b = r.getBoundingClientRect();
            return y < b.top + b.height / 2;
          });
          if (next) { if (row.nextElementSibling !== next) ul.insertBefore(row, next); }
          else if (ul.lastElementChild !== row) ul.appendChild(row);
        };
        const tick = () => {
          const b = scroller.getBoundingClientRect();
          if (y < b.top + 56) scroller.scrollTop -= 12;
          else if (y > b.bottom - 56) scroller.scrollTop += 12;
          reorder();
          raf = requestAnimationFrame(tick);
        };
        const move = (ev) => { y = ev.clientY; };
        const end = () => {
          cancelAnimationFrame(raf);
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", end);
          window.removeEventListener("pointercancel", end);
          document.body.classList.remove("is-dragging");
          const order = [...ul.querySelectorAll(".task-row")].map((r) => r.dataset.id);
          const list = dayTasks(key);
          const byId = new Map(list.map((t) => [t.id, t]));
          const sorted = order.map((id) => byId.get(id)).filter(Boolean);
          if (sorted.length === list.length && order.some((id, i) => id !== list[i].id)) {
            state.days[key] = sorted;
            scheduleSave(state, true);
            triggerHaptic("light");
          }
          renderToday();
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", end);
        window.addEventListener("pointercancel", end);
        tick();
      });
    });
  }

  function renderToday() {
    const box = $("todayContainer");
    const date = dayDate(dayOffset);
    const key = dayKey(date);
    const tasks = dayTasks(key);
    const overdue = dayOffset === 0 && Object.keys(state.days).some((k) => k < key && (state.days[k] || []).some((t) => !t.done));

    const rowHtml = (t) => {
      const time = t.start ? t.start + (t.duration ? "–" + endTime(t.start, t.duration) : "") : "";
      const meta = [time, t.duration ? fmtDur(t.duration) : ""].filter(Boolean).join(" · ");
      return `
        <li class="step-row task-row prio-${t.priority} ${t.done ? "checked" : ""}" data-id="${esc(t.id)}" title="Приоритет: ${PRIO[t.priority].toLowerCase()}">
          <span class="drag-handle" data-drag title="Перетащить">⋮⋮</span>
          <span class="step-checkbox" data-toggle>${t.done ? "✓" : ""}</span>
          <div class="task-main">
            <span class="step-text">${esc(t.title)}</span>
            ${meta ? `<span class="task-meta">${esc(meta)}</span>` : ""}
            ${t.note ? `<span class="task-note">${esc(t.note)}</span>` : ""}
          </div>
          <button class="icon-btn danger" data-remove title="Удалить">✕</button>
        </li>`;
    };

    box.innerHTML = `
      <div class="day-nav">
        <button class="btn" data-day="-1">‹</button>
        <strong>${esc(date.toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "long" }))}</strong>
        <button class="btn" data-day="1">›</button>
      </div>
      <div class="day-add">
        <input type="text" id="fieldTask" placeholder="Быстро добавить задачу" maxlength="300" />
        <button class="btn btn-primary" id="btnAddTask" title="Добавить">+</button>
      </div>
      <button class="btn day-add-full" id="btnAddTaskFull">Задача с временем и заметкой</button>
      <p class="day-stat">${tasks.length ? "Выполнено " + tasks.filter((t) => t.done).length + " из " + tasks.length : "На этот день задач пока нет"}</p>
      <ul class="steps-list">${tasks.map(rowHtml).join("")}</ul>
      ${overdue ? `<button class="btn" id="btnCarry">Перенести невыполненное на сегодня</button>` : ""}
    `;

    const commit = (immediate) => { renderToday(); scheduleSave(state, immediate); };
    box.querySelectorAll("[data-day]").forEach((b) => {
      b.onclick = () => { dayOffset += Number(b.dataset.day); renderToday(); };
    });
    const input = box.querySelector("#fieldTask");
    const add = () => {
      const title = input.value.trim();
      if (!title) return;
      tasks.push(normTask({ title }));
      commit(true);
      const f = $("fieldTask");
      if (f) f.focus();
    };
    box.querySelector("#btnAddTask").onclick = add;
    input.onkeydown = (e) => { if (e.key === "Enter") add(); };
    box.querySelector("#btnAddTaskFull").onclick = () => openTaskModal(key, null);

    box.querySelectorAll(".task-row").forEach((row) => {
      row.onclick = (e) => {
        const t = tasks.find((x) => x.id === row.dataset.id);
        if (!t || e.target.closest("[data-drag]")) return;
        if (e.target.closest("[data-remove]")) return askRemoveTask(key, t.id);
        if (e.target.closest("[data-toggle]")) {
          t.done = !t.done;
          triggerHaptic("light");
          return commit(true);
        }
        openTaskModal(key, t.id);
      };
    });
    enableTaskDrag(box.querySelector(".steps-list"), key);

    const carry = box.querySelector("#btnCarry");
    if (carry) carry.onclick = () => {
      Object.keys(state.days).filter((k) => k < key).forEach((k) => {
        const old = dayTasks(k);
        tasks.push(...old.filter((t) => !t.done));
        state.days[k] = old.filter((t) => t.done);
      });
      commit(true);
    };
  }


  document.getElementById("inspectorCloseArea").onclick = closeInspectorOnMobile;

  // --------------------------------------------------------------------------
  // 7. BOOTSTRAP
  // --------------------------------------------------------------------------
  (async function start() {
    initAccountBadge();
    setupCanvasGestures();
    state = await loadFromTelegramAccount();
    if (!state) {
      document.body.innerHTML = '<p style="padding:32px;text-align:center">Не удалось загрузить данные из облака. Они не изменены. Закрой приложение и открой снова.</p>';
      return;
    }
    window.addEventListener("pagehide", () => {
      writeLocal(state);
      if (saveQueueTimer) { clearTimeout(saveQueueTimer); persist(state); }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && saveQueueTimer) { clearTimeout(saveQueueTimer); persist(state); }
    });
    renderAll();
    requestAnimationFrame(centerCanvasView);
  })();
})();
