(function () {
  "use strict";

  // ?preview=1 — demo data, ?preview=wide — the same data across a long funnel, which is
  // the shape a real portal with a custom pipeline can produce and the one a donut cannot
  // carry. Both are offline modes and never reach the portal.
  var PREVIEW_MODE = new URLSearchParams(location.search).get("preview");
  var PREVIEW = PREVIEW_MODE === "1" || PREVIEW_MODE === "wide";
  var PREVIEW_WIDE = PREVIEW_MODE === "wide";
  var THEME_KEY = "sales-dashboard-theme";
  var PREVIEW_USER = "12";

  var state = {
    config: { portalDomain: null, appVersion: "" },
    session: null,
    categories: [],
    category: null,
    statuses: [],
    statusesKey: null,
    period: null,
    pendingPreset: null,
    quarter: 1,
    half: 1,
    limit: 10,
    sort: "createdAt:desc",
    metrics: null,
    deals: [],
    stageChart: null
  };

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function isoDate(date) {
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
  }
  function parseIso(value) {
    var parts = String(value).split("-");
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  }
  function isValidIsoDate(value) {
    var text = String(value == null ? "" : value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    var parts = text.split("-");
    var year = Number(parts[0]);
    var month = Number(parts[1]);
    var day = Number(parts[2]);
    if (year < 1900 || year > 2200) return false;
    var date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  }
  function fmtRange(from, to) {
    var fmt = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "long", year: "numeric" });
    return fmt.format(parseIso(from)) + " — " + fmt.format(parseIso(to));
  }
  function plural(n, one, few, many) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  }
  function money(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Number(value));
  }

  function showView(id) {
    ["view-funnels", "view-period", "view-dashboard", "view-gate"].forEach(function (name) {
      var node = $(name);
      if (node) node.classList.toggle("hidden", name !== id);
    });
    var boot = $("boot");
    if (boot) boot.classList.add("hidden");
    if (id === "view-dashboard") window.scrollTo({ top: 0 });
    fitWindow();
  }

  function fitWindow() {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "vibe:resize", height: document.documentElement.scrollHeight }, "*");
      }
    } catch (error) { /* noop */ }
  }

  function noticeHtml(title, text, extra) {
    return '<div class="notice notice-error">' +
      '<p class="notice-title"><strong>' + esc(title) + "</strong></p>" +
      (text ? "<p>" + esc(text) + "</p>" : "") +
      (extra ? "<p>" + esc(extra) + "</p>" : "") +
      "</div>";
  }

  function gate(title, text, actionLabel) {
    $("gate-title").textContent = title;
    $("gate-text").textContent = text;
    $("gate-action").textContent = actionLabel || "Открыть заново";
    showView("view-gate");
  }

  /* ---------- data access: only own /api/*, never the portal ---------- */

  function api(path, options) {
    options = options || {};
    var init = {
      method: options.method || "GET",
      cache: "no-store",
      headers: { Accept: "application/json" }
    };
    if (options.body) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    return fetch(path, init).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (payload) {
        if (response.status === 202) {
          throw { kind: "loading", error: (payload && payload.error) || "Данные ещё загружаются." };
        }
        if (!response.ok || !payload || payload.ok === false) {
          throw {
            kind: (payload && payload.kind) || "portal_error",
            error: (payload && payload.error) || "Ошибка " + response.status,
            code: payload && payload.code
          };
        }
        return payload.data;
      });
    });
  }

  // The portal is slow: a route may answer 202 while it builds the answer in the
  // background. Poll a few times instead of keeping one request open for minutes.
  function apiWithPolling(path, options, attempts) {
    var left = attempts == null ? 12 : attempts;
    function attempt() {
      return api(path, options).catch(function (error) {
        if (error && error.kind === "loading" && left > 0) {
          left -= 1;
          return new Promise(function (resolve) { setTimeout(resolve, 1500); }).then(attempt);
        }
        throw error;
      });
    }
    return attempt();
  }

  /* ---------- periods ---------- */

  function presetRange(key, opts) {
    opts = opts || {};
    var now = new Date();
    var year = now.getFullYear();
    var month = now.getMonth();
    var from;
    var to;
    if (key === "week") {
      to = new Date();
      from = new Date();
      from.setDate(to.getDate() - 7);
    } else if (key === "month") {
      to = new Date();
      from = new Date();
      from.setMonth(to.getMonth() - 1);
    } else if (key === "quarter") {
      var q = opts.quarter != null ? Number(opts.quarter) - 1 : Math.floor(month / 3);
      if (q < 0 || q > 3) q = Math.floor(month / 3);
      from = new Date(year, q * 3, 1);
      to = new Date(year, q * 3 + 3, 0);
    } else if (key === "halfyear") {
      var h = opts.half != null ? Number(opts.half) - 1 : Math.floor(month / 6);
      if (h < 0 || h > 1) h = Math.floor(month / 6);
      from = new Date(year, h * 6, 1);
      to = new Date(year, h * 6 + 6, 0);
    } else {
      from = new Date(year, 0, 1);
      to = new Date(year, 11, 31);
    }
    from.setHours(0, 0, 0, 0);
    to.setHours(0, 0, 0, 0);
    return { from: isoDate(from), to: isoDate(to) };
  }

  function periodChips(key) {
    document.querySelectorAll("#period-presets .chip").forEach(function (chip) {
      chip.classList.toggle("is-active", chip.getAttribute("data-preset") === key);
    });
    document.querySelectorAll("#dash-presets .chip").forEach(function (chip) {
      var preset = chip.getAttribute("data-preset");
      chip.classList.toggle("is-active", preset === key || (preset === "custom" && key === "custom"));
    });
    $("dash-period-label").textContent = state.period ? fmtRange(state.period.from, state.period.to) : "";
    $("dash-custom-panel").classList.toggle("hidden", !state.period || state.period.key !== "custom");
    if (key === "quarter" || key === "halfyear") showSubRow("dash-sub", key);
    else hideSubRow("dash-sub");
  }

  function subButtonsHtml(key, active) {
    if (key === "quarter") {
      return [1, 2, 3, 4].map(function (q) {
        return '<button type="button" class="chip chip-sub' + (q === active ? " is-active" : "") +
          '" data-sub="' + q + '">' + q + " квартал</button>";
      }).join("");
    }
    if (key === "halfyear") {
      return [1, 2].map(function (h) {
        return '<button type="button" class="chip chip-sub' + (h === active ? " is-active" : "") +
          '" data-sub="' + h + '">' + h + "-е полугодие</button>";
      }).join("");
    }
    return "";
  }

  function showSubRow(id, key) {
    var node = $(id);
    var html = subButtonsHtml(key, key === "quarter" ? state.quarter : state.half);
    node.innerHTML = html;
    node.classList.toggle("hidden", !html);
  }

  function hideSubRow(id) {
    var node = $(id);
    node.classList.add("hidden");
    node.innerHTML = "";
  }

  function readCustomDates(fromInput, toInput, button, hint) {
    var from = fromInput.value;
    var to = toInput.value;
    var valid = isValidIsoDate(from) && isValidIsoDate(to) && from <= to;
    button.disabled = !valid;
    if (hint) {
      if (!from || !to) hint.textContent = "Укажите обе даты.";
      else if (!isValidIsoDate(from) || !isValidIsoDate(to)) hint.textContent = "Укажите корректные даты.";
      else if (from > to) hint.textContent = "Дата начала не может быть позже даты окончания.";
      else hint.textContent = "Выбран период " + fmtRange(from, to);
    }
    return valid ? { from: from, to: to } : null;
  }

  /* ---------- rendering ---------- */

  function renderFunnels() {
    var list = $("funnels");
    $("funnels-loading").classList.add("hidden");
    if (!state.categories.length) {
      list.innerHTML = "";
      $("funnels-error").classList.remove("hidden");
      $("funnels-error").innerHTML = noticeHtml("Воронок не найдено", "На портале нет доступных воронок сделок.");
      return;
    }
    $("funnels-error").classList.add("hidden");
    list.innerHTML = state.categories.map(function (cat, index) {
      return '<button type="button" class="funnel" data-cat="' + esc(cat.id) + '">' +
        '<span class="funnel-index">' + pad2(index + 1) + "</span>" +
        "<span>" +
          '<span class="funnel-name">' + esc(cat.name || "Без названия") + "</span>" +
          '<span class="funnel-meta">' + (String(cat.id) === "0" ? "Основная воронка" : "Воронка №" + esc(cat.id)) + "</span>" +
        "</span>" +
      "</button>";
    }).join("");
    fitWindow();
  }

  function kpiBadge(stateKind, processed) {
    if (stateKind === "partial") {
      return '<div class="kpi-badge">Неполные данные: обработано ' +
        esc(processed == null ? "неизвестно" : processed) + " записей</div>";
    }
    return "";
  }

  function renderKpi(metrics) {
    var kpi = metrics.kpi;
    var unavailable = kpi.state === "unavailable";
    var badge = kpiBadge(kpi.state, metrics.meta && metrics.meta.recordsProcessed);
    $("kpi").innerHTML =
      '<div class="kpi-cell">' +
        '<p class="kpi-label">Сумма открытых сделок</p>' +
        '<p class="kpi-value">' + (unavailable ? "—" : esc(money(kpi.openSum))) + "</p>" +
        '<p class="kpi-sub">' + (unavailable ? "показатель недоступен" : "сделки в работе, без конвертации") + "</p>" +
      "</div>" +
      '<div class="kpi-cell">' +
        '<p class="kpi-label">Выиграно</p>' +
        '<p class="kpi-value">' + (unavailable ? "—" : esc(String(kpi.wonCount))) + "</p>" +
        '<p class="kpi-sub">' + (unavailable ? "показатель недоступен" : esc(money(kpi.wonSum)) + " сумма выигранных") + "</p>" +
      "</div>" +
      '<div class="kpi-cell">' +
        '<p class="kpi-label">Средний чек</p>' +
        '<p class="kpi-value">' + (unavailable ? "—" : esc(money(kpi.avg))) + "</p>" +
        '<p class="kpi-sub">' + (unavailable ? "показатель недоступен" : "по выигранным сделкам") + "</p>" +
      "</div>" +
      (badge ? '<div class="kpi-wide">' + badge + "</div>" : "");
  }

  function svgDonut(rows, values, colors, centerLabel, centerValue) {
    var size = 220;
    var radius = 84;
    var stroke = 26;
    var circumference = 2 * Math.PI * radius;
    var sum = values.reduce(function (a, b) { return a + b; }, 0);
    var offset = 0;
    var segments = "";
    values.forEach(function (value, index) {
      var length = sum > 0 ? (value / sum) * circumference : 0;
      segments += '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + radius + '"' +
        ' fill="none" stroke="' + colors[index] + '" stroke-width="' + stroke + '"' +
        ' stroke-dasharray="' + length + " " + (circumference - length) + '"' +
        ' stroke-dashoffset="' + (-offset) + '"' +
        ' transform="rotate(-90 ' + size / 2 + " " + size / 2 + ')"></circle>';
      offset += length;
    });
    return '<div class="donut-canvas"><svg viewBox="0 0 ' + size + " " + size + '" role="img" aria-label="Сводка по стадиям">' +
      '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + radius + '" fill="none" stroke="var(--surface-2)" stroke-width="' + stroke + '"></circle>' +
      segments +
      "</svg>" +
      '<div class="donut-center"><span class="donut-center-label">' + esc(centerLabel) + "</span>" +
      '<span class="donut-center-value">' + esc(centerValue) + "</span></div></div>";
  }

  function renderStages(metrics) {
    var container = $("stages");
    var stages = metrics.stages || [];
    var note = $("stages-note");

    if (metrics.kpi.state === "unavailable") {
      container.innerHTML = '<div class="empty">Показатель недоступен: портал не отдал сводку за этот период.</div>';
      note.textContent = "";
      return;
    }
    if (!stages.length) {
      container.innerHTML = '<div class="empty">За выбранный период сделок нет</div>';
      note.textContent = "";
      return;
    }

    var model = null;
    if (typeof window.SalesChartData === "object" && window.SalesChartData) {
      model = window.SalesChartData.prepareChartModel(stages);
    }
    if (!model || !model.values.length) {
      container.innerHTML = '<div class="empty">Диаграмма недоступна: сводка по стадиям не собрана.</div>';
      note.textContent = "";
      return;
    }

    var centerLabel = model.measure === "sum" ? "Всего" : "Всего сделок";
    var centerValue = model.measure === "sum" ? money(model.total) : String(model.total);

    // The list stays complete even when the picture folds the tail into «Прочие», so no
    // stage of an arbitrary funnel is ever lost from the screen.
    var legend = model.rows.map(function (row) {
      return "<li>" +
        '<span class="donut-dot" style="background:' + esc(row.color) + '"></span>' +
        "<span>" +
          '<span class="donut-name">' + esc(row.name) + "</span>" +
          '<span class="donut-meta">' + esc(money(row.sum)) + " · " + row.count + " " +
            plural(row.count, "сделка", "сделки", "сделок") + "</span>" +
        "</span>" +
      "</li>";
    }).join("");

    var chart = typeof window.Chart === "function";
    var picture = svgDonut(model.rows, model.values, model.colors, centerLabel, centerValue);
    if (chart) {
      picture = model.type === "bar"
        ? '<div class="donut-canvas chart-bars" style="height:' +
            Math.min(520, Math.max(200, model.values.length * 30)) + 'px">' +
            '<canvas id="stage-chart" role="img" aria-label="Сводка по стадиям"></canvas></div>'
        : '<div class="donut-canvas">' +
            '<canvas id="stage-chart" role="img" aria-label="Сводка по стадиям"></canvas>' +
            '<div class="donut-center"><span class="donut-center-label">' + esc(centerLabel) + "</span>" +
            '<span class="donut-center-value">' + esc(centerValue) + "</span></div></div>";
    }

    container.innerHTML = '<div class="donut' + (model.type === "bar" ? " donut-bars" : "") + '">' + picture +
      '<ul class="donut-legend">' + legend + "</ul>" +
    "</div>";

    if (chart) mountStageChart(model, centerLabel, centerValue);

    var totalCount = stages.reduce(function (s, stage) { return s + stage.count; }, 0);
    var pieces = ["всего " + totalCount + " " + plural(totalCount, "сделка", "сделки", "сделок")];
    if (model.type === "bar" && model.rows.length > model.shown) {
      pieces.push("на диаграмме " + model.shown + " крупнейших стадий, ещё " +
        (model.rows.length - model.shown) + " — в «Прочих»");
    }
    if (model.dropped) {
      pieces.push(model.dropped + " " + plural(model.dropped, "стадия", "стадии", "стадий") +
        " без данных не показаны");
    }
    if (model.negative) {
      pieces.push("стадий с отрицательной суммой (" + model.negative + ") из диаграммы исключены");
    }
    if (metrics.kpi.state === "partial") {
      pieces.push("неполные данные: обработано " +
        (metrics.meta && metrics.meta.recordsProcessed != null ? metrics.meta.recordsProcessed : "неизвестно") + " записей");
    }
    note.textContent = pieces.join(" · ");
  }

  var stageChart = null;

  function cssColor(name, fallback) {
    try {
      var value = getComputedStyle(document.documentElement).getPropertyValue(name);
      return (value || "").trim() || fallback;
    } catch (error) {
      return fallback;
    }
  }

  function chartTooltip(model, context) {
    var raw = typeof context.parsed === "number" ? context.parsed : context.parsed.x;
    var share = model.total > 0 ? Math.round((raw / model.total) * 100) : 0;
    var value = model.measure === "sum"
      ? money(raw)
      : raw + " " + plural(raw, "сделка", "сделки", "сделок");
    return " " + value + " · " + share + "%";
  }

  // Chart.js draws the picture; if the library or a single draw call is unavailable, the
  // hand-made donut takes its place, so a canvas failure never leaves an empty block.
  function mountStageChart(model, centerLabel, centerValue) {
    var canvas = document.getElementById("stage-chart");
    if (!canvas || typeof window.Chart !== "function") return;
    if (stageChart) {
      try { stageChart.destroy(); } catch (error) { /* already torn down with the block */ }
      stageChart = null;
    }

    var dataset = {
      data: model.values,
      backgroundColor: model.colors,
      borderColor: cssColor("--bg", "#f2f0eb"),
      borderWidth: 2,
      hoverOffset: 4
    };
    var options = {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 250 },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: function (context) { return chartTooltip(model, context); } } }
      }
    };

    if (model.type === "bar") {
      dataset.borderWidth = 0;
      dataset.borderRadius = 4;
      dataset.maxBarThickness = 22;
      options.indexAxis = "y";
      options.scales = {
        x: { display: false, grid: { display: false }, border: { display: false } },
        y: {
          grid: { display: false },
          border: { display: false },
          ticks: { color: cssColor("--ink-soft", "#4c4a45"), font: { size: 12 }, autoSkip: false }
        }
      };
    } else {
      options.cutout = "64%";
    }

    try {
      stageChart = new window.Chart(canvas, {
        type: model.type === "bar" ? "bar" : "doughnut",
        data: { labels: model.labels, datasets: [dataset] },
        options: options
      });
    } catch (error) {
      stageChart = null;
      if (canvas.parentElement) {
        canvas.parentElement.outerHTML =
          svgDonut(model.rows, model.values, model.colors, centerLabel, centerValue);
      }
    }
  }

  function portalBase() {
    var domain = state.config && state.config.portalDomain;
    if (!domain || PREVIEW) return "";
    return "https://" + String(domain).replace(/^https?:\/\//, "").replace(/\/$/, "");
  }

  function dealUrl(id) {
    var base = portalBase();
    return base ? base + "/crm/deal/details/" + encodeURIComponent(id) + "/" : "";
  }

  function userUrl(id) {
    var base = portalBase();
    return base ? base + "/company/personal/user/" + encodeURIComponent(id) + "/" : "";
  }

  function renderDeals() {
    var container = $("deals");
    if (!state.deals.length) {
      container.innerHTML = '<div class="empty">В этой воронке пока нет сделок</div>';
      return;
    }
    var stageNames = {};
    state.statuses.forEach(function (status) { stageNames[status.statusId] = status.name; });

    container.innerHTML = state.deals.map(function (deal) {
      var title = deal.title || "Без названия";
      var url = dealUrl(deal.id);
      var stage = stageNames[deal.stageId] || deal.stageId || "—";
      var ownerName = deal.assignedById === "0" ? "Не назначен" : (deal.assignedName || "Сотрудник #" + deal.assignedById);
      var ownerHref = deal.assignedById === "0" ? "" : userUrl(deal.assignedById);

      var titleHtml = url
        ? '<a class="deal-title" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(title) + '">' + esc(title) + "</a>"
        : '<span class="deal-title" title="' + esc(title) + '">' + esc(title) + "</span>";
      var ownerHtml = ownerHref
        ? '<a class="deal-owner" href="' + esc(ownerHref) + '" target="_blank" rel="noopener noreferrer">' + esc(ownerName) + "</a>"
        : '<span class="deal-owner">' + esc(ownerName) + "</span>";

      return '<div class="deal-row">' +
        titleHtml +
        '<div class="deal-sum">' + esc(money(deal.amount)) + "</div>" +
        '<div class="deal-stage" title="' + esc(stage) + '">' + esc(stage) + "</div>" +
        ownerHtml +
      "</div>";
    }).join("");
    fitWindow();
  }

  /* ---------- data flow ---------- */

  function selectCategory(id) {
    var category = state.categories.filter(function (item) { return String(item.id) === String(id); })[0];
    if (!category) return;
    state.category = category;
    state.statuses = [];
    state.statusesKey = null;
    state.period = null;
    state.pendingPreset = null;
    state.metrics = null;
    state.deals = [];
    $("period-funnel-name").textContent = category.name;
    $("dash-funnel").textContent = category.name;
    $("date-from").value = "";
    $("date-to").value = "";
    $("apply-custom").disabled = true;
    $("period-hint").textContent = "Выберите готовый период или укажите свои даты.";
    hideSubRow("period-sub");
    hideSubRow("dash-sub");
    showView("view-period");
  }

  async function ensureStatuses(categoryId) {
    var key = String(categoryId);
    if (state.statusesKey === key && state.statuses.length) return state.statuses;
    if (PREVIEW) {
      state.statuses = previewStatuses(key);
      state.statusesKey = key;
      return state.statuses;
    }
    var data = await apiWithPolling("/api/statuses?categoryId=" + encodeURIComponent(key));
    state.statuses = data.items || [];
    state.statusesKey = key;
    return state.statuses;
  }

  function setLoading(isLoading) {
    $("dash-loading").classList.toggle("hidden", !isLoading);
    if (isLoading) $("dash-error").classList.add("hidden");
  }

  function showDashError(error) {
    setLoading(false);
    $("dash-error").classList.remove("hidden");
    var message = (error && error.error) || "Портал не ответил.";
    var extra = error && error.kind === "access_denied"
      ? "Доступ к этим данным выдаёт администратор портала."
      : "Повторите попытку позже.";
    $("dash-error").innerHTML = noticeHtml("Не удалось получить данные", message, extra);
    if (error && (error.kind === "session_missing" || error.kind === "session_unknown")) {
      gate("Не удалось определить сотрудника", message);
    }
    fitWindow();
  }

  async function loadDashboard() {
    if (!state.category || !state.period) return;
    showView("view-dashboard");
    periodChips(state.period.key);
    $("dash-content").classList.add("hidden");
    setLoading(true);
    try {
      await ensureStatuses(state.category.id);
      var body = {
        categoryId: String(state.category.id),
        from: state.period.from,
        to: state.period.to
      };

      var metricsPromise = PREVIEW
        ? Promise.resolve(previewMetrics(state.category.id, state.period))
        : apiWithPolling("/api/metrics", { method: "POST", body: body });
      var dealsPromise = loadDeals();

      var results = await Promise.allSettled([metricsPromise, dealsPromise]);
      if (results[0].status === "rejected") throw results[0].reason;
      state.metrics = results[0].value;
      if (results[1].status === "fulfilled") state.deals = results[1].value.items || [];
      else state.deals = [];

      $("dash-content").classList.remove("hidden");
      renderKpi(state.metrics);
      renderStages(state.metrics);
      renderDeals();
      setLoading(false);
      fitWindow();
    } catch (error) {
      showDashError(error);
    }
  }

  function loadDeals() {
    if (!state.category) return Promise.resolve({ items: [] });
    if (PREVIEW) {
      var all = previewDeals(String(state.category.id));
      var sorted = all.slice();
      if (state.sort === "amount:asc") sorted.sort(function (a, b) { return a.amount - b.amount; });
      else if (state.sort === "amount:desc") sorted.sort(function (a, b) { return b.amount - a.amount; });
      else sorted.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
      return Promise.resolve({ items: sorted.slice(0, state.limit) });
    }
    return apiWithPolling("/api/deals", {
      method: "POST",
      body: { categoryId: String(state.category.id), limit: state.limit, sort: state.sort }
    });
  }

  async function reloadDeals() {
    if (!state.metrics) return;
    try {
      var data = await loadDeals();
      state.deals = data.items || [];
      renderDeals();
    } catch (error) {
      showDashError(error);
    }
  }

  function applyPreset(key, sub) {
    if (!state.category) return;
    var opts = {};
    if (key === "quarter") {
      if (sub != null) state.quarter = Number(sub);
      opts.quarter = state.quarter;
    } else if (key === "halfyear") {
      if (sub != null) state.half = Number(sub);
      opts.half = state.half;
    }
    state.pendingPreset = null;
    state.period = Object.assign({ key: key }, presetRange(key, opts));
    $("dash-date-from").value = state.period.from;
    $("dash-date-to").value = state.period.to;
    loadDashboard();
  }

  function applyCustom(from, to) {
    if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) return;
    state.period = { key: "custom", from: from, to: to };
    $("dash-date-from").value = from;
    $("dash-date-to").value = to;
    loadDashboard();
  }

  function setPeriodPresetActive(key) {
    document.querySelectorAll("#period-presets .chip").forEach(function (chip) {
      chip.classList.toggle("is-active", chip.getAttribute("data-preset") === key);
    });
  }

  /* ---------- events ---------- */

  function wireEvents() {
    $("funnels").addEventListener("click", function (event) {
      var tile = event.target.closest("[data-cat]");
      if (tile) selectCategory(tile.getAttribute("data-cat"));
    });
    $("back-to-funnels").addEventListener("click", function () { showView("view-funnels"); });
    $("dash-change-funnel").addEventListener("click", function () { showView("view-funnels"); });
    $("gate-action").addEventListener("click", function () { location.reload(); });

    $("period-presets").addEventListener("click", function (event) {
      var chip = event.target.closest("[data-preset]");
      if (!chip) return;
      var key = chip.getAttribute("data-preset");
      if (key === "quarter" || key === "halfyear") {
        state.pendingPreset = key;
        setPeriodPresetActive(key);
        showSubRow("period-sub", key);
        return;
      }
      setPeriodPresetActive(key);
      applyPreset(key);
    });

    $("period-sub").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-sub]");
      if (!btn || !state.pendingPreset) return;
      applyPreset(state.pendingPreset, Number(btn.getAttribute("data-sub")));
    });

    $("dash-sub").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-sub]");
      if (!btn || !state.period) return;
      var key = state.period.key;
      if (key !== "quarter" && key !== "halfyear") return;
      applyPreset(key, Number(btn.getAttribute("data-sub")));
    });

    $("dash-presets").addEventListener("click", function (event) {
      var chip = event.target.closest("[data-preset]");
      if (!chip) return;
      var key = chip.getAttribute("data-preset");
      if (key === "custom") {
        var hidden = $("dash-custom-panel").classList.toggle("hidden");
        if (!hidden && !$("dash-date-from").value && state.period) {
          $("dash-date-from").value = state.period.from;
          $("dash-date-to").value = state.period.to;
          $("dash-apply-custom").disabled = false;
        }
        return;
      }
      applyPreset(key);
    });

    ["date-from", "date-to"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        readCustomDates($("date-from"), $("date-to"), $("apply-custom"), $("period-hint"));
      });
    });
    $("apply-custom").addEventListener("click", function () {
      var range = readCustomDates($("date-from"), $("date-to"), $("apply-custom"), $("period-hint"));
      if (range) applyCustom(range.from, range.to);
    });
    ["dash-date-from", "dash-date-to"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        readCustomDates($("dash-date-from"), $("dash-date-to"), $("dash-apply-custom"), null);
      });
    });
    $("dash-apply-custom").addEventListener("click", function () {
      var from = $("dash-date-from").value;
      var to = $("dash-date-to").value;
      if (isValidIsoDate(from) && isValidIsoDate(to) && from <= to) applyCustom(from, to);
    });

    $("deals-limit").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-limit]");
      if (!btn) return;
      state.limit = Number(btn.getAttribute("data-limit"));
      document.querySelectorAll("#deals-limit button").forEach(function (item) {
        item.classList.toggle("is-active", item === btn);
      });
      reloadDeals();
    });
    $("deals-sort").addEventListener("change", function (event) {
      state.sort = event.target.value;
      reloadDeals();
    });

    $("theme-toggle").addEventListener("click", function () {
      var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next);
      fitWindow();
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    $("theme-toggle").textContent = theme === "dark" ? "Светлая тема" : "Тёмная тема";
    try { localStorage.setItem(THEME_KEY, theme); } catch (error) { /* noop */ }
  }

  function initTheme() {
    var stored = null;
    try { stored = localStorage.getItem(THEME_KEY); } catch (error) { /* noop */ }
    if (stored !== "dark" && stored !== "light") {
      stored = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    applyTheme(stored);
  }

  /* ---------- preview data (only for ?preview=1) ---------- */

  var PREVIEW_CATEGORIES = [
    { id: "0", name: "Общая воронка" },
    { id: "1", name: "Отдел продаж" },
    { id: "4", name: "Партнёрские сделки" }
  ];
  var PREVIEW_TITLES = [
    "Поставка офисной мебели — ООО «Вектор»",
    "Внедрение CRM — сеть клиник «Здоровье»",
    "Ремонт складского помещения — «Логистик Плюс»",
    "Годовой контракт на обслуживание — «Северсталь-Сервис»",
    "Разработка корпоративного портала — «Альфа Групп»",
    "Поставка печатной техники — «Полиграф»",
    "Обучение сотрудников — «Интеграция»",
    "Монтаж видеонаблюдения — «Безопасность-М»",
    "Консалтинг по автоматизации — «Ладога»",
    "Поставка серверного оборудования — «Дата Центр»",
    "Аудит бизнес-процессов — «Строительная компания №1»",
    "Лицензии на ПО — «Медиа Холдинг»"
  ];

  function previewStatuses(categoryId) {
    var base = [
      { statusId: "NEW", name: "Новая", semantics: "P", sort: 10 },
      { statusId: "PREPARATION", name: "Подготовка документов", semantics: "P", sort: 20 },
      { statusId: "EXECUTING", name: "В работе", semantics: "P", sort: 30 },
      { statusId: "WON", name: "Сделка выиграна", semantics: "S", sort: 40 },
      { statusId: "LOSE", name: "Сделка проиграна", semantics: "F", sort: 50 }
    ];
    if (PREVIEW_WIDE) {
      for (var step = 1; step <= 12; step += 1) {
        base.push({
          statusId: "STEP" + step,
          name: "Этап согласования " + step,
          semantics: "P",
          sort: 60 + step * 10
        });
      }
    }
    if (categoryId === "0") return base;
    return base.map(function (stage) {
      return Object.assign({}, stage, { statusId: "C" + categoryId + ":" + stage.statusId });
    });
  }

  function previewDeals(categoryId) {
    var statuses = previewStatuses(categoryId);
    var deals = [];
    var today = new Date();
    // Wide mode has to fill every one of the long funnel's stages for the manager whose
    // dashboard is shown, otherwise the picture would still hold a dozen slices.
    var total = PREVIEW_WIDE ? Math.max(96, statuses.length * 6) : 30;
    for (var i = 0; i < total; i += 1) {
      var stage = statuses[(i * 3 + 1) % statuses.length];
      var created = new Date(today.getTime() - i * 2.3 * 24 * 3600 * 1000);
      deals.push({
        id: String(1000 + Number(categoryId) * 100 + i),
        title: PREVIEW_TITLES[(i + Number(categoryId) * 3) % PREVIEW_TITLES.length],
        amount: 48000 + ((i * 7919) % 24) * 23500,
        currency: "RUB",
        stageId: stage.statusId,
        assignedById: String(PREVIEW_WIDE
          ? 12
          : [12, 27, 41, 58][i % 4]),
        assignedName: PREVIEW_WIDE
          ? "Анна Ковалёва"
          : ["Анна Ковалёва", "Дмитрий Соколов", "Мария Лебедева", "Игорь Панов"][i % 4],
        createdAt: created.toISOString()
      });
    }
    return deals;
  }

  function previewMetrics(categoryId, period) {
    var statuses = previewStatuses(categoryId);
    var deals = previewDeals(categoryId).filter(function (deal) {
      var day = deal.createdAt.slice(0, 10);
      return day >= period.from && day <= period.to && deal.assignedById === PREVIEW_USER;
    });
    var stageMap = {};
    statuses.forEach(function (status) { stageMap[status.statusId] = status; });
    var stages = {};
    var openSum = 0;
    var wonCount = 0;
    var wonSum = 0;
    deals.forEach(function (deal) {
      if (!stages[deal.stageId]) stages[deal.stageId] = { statusId: deal.stageId, count: 0, sum: 0 };
      stages[deal.stageId].count += 1;
      stages[deal.stageId].sum += deal.amount;
      var semantics = stageMap[deal.stageId] ? stageMap[deal.stageId].semantics : "";
      if (semantics === "S") { wonCount += 1; wonSum += deal.amount; }
      else if (semantics !== "F") { openSum += deal.amount; }
    });
    var list = Object.keys(stages).map(function (id) {
      var status = stageMap[id];
      return {
        statusId: id,
        name: status ? status.name : id,
        semantics: status ? status.semantics : "",
        count: stages[id].count,
        sum: stages[id].sum
      };
    });
    return {
      kpi: { openSum: openSum, wonCount: wonCount, wonSum: wonSum, avg: wonCount ? wonSum / wonCount : 0, state: "complete" },
      stages: list,
      meta: { state: "complete", truncated: false, recordsProcessed: deals.length }
    };
  }

  /* ---------- boot ---------- */

  async function loadFunnels() {
    $("funnels-loading").classList.remove("hidden");
    $("funnels-error").classList.add("hidden");
    try {
      var data = PREVIEW
        ? { items: PREVIEW_CATEGORIES }
        : await apiWithPolling("/api/funnels");
      state.categories = (data.items || []).map(function (item) {
        return { id: String(item.id), name: item.name };
      });
      if (!state.categories.some(function (item) { return item.id === "0"; })) {
        state.categories.unshift({ id: "0", name: "Общая воронка" });
      }
      renderFunnels();
    } catch (error) {
      $("funnels-loading").classList.add("hidden");
      $("funnels-error").classList.remove("hidden");
      $("funnels-error").innerHTML = noticeHtml(
        "Не удалось загрузить воронки",
        (error && error.error) || "Портал не ответил.",
        "Проверьте, что приложению доступны данные CRM, и повторите попытку."
      );
    }
  }

  async function boot() {
    var now = new Date();
    state.quarter = Math.floor(now.getMonth() / 3) + 1;
    state.half = Math.floor(now.getMonth() / 6) + 1;
    initTheme();
    wireEvents();

    if (PREVIEW) {
      $("preview-banner").classList.remove("hidden");
      state.session = { userId: PREVIEW_USER, name: "Демонстрационный сотрудник" };
      $("session-name").textContent = "Демо-режим";
      showView("view-funnels");
      loadFunnels();
      return;
    }

    var results = await Promise.allSettled([api("/api/config"), api("/api/session")]);
    if (results[0].status === "fulfilled") state.config = results[0].value || state.config;

    if (results[1].status === "rejected") {
      var error = results[1].reason || {};
      gate(
        error.kind === "no_key" ? "Приложение запущено без ключа" : "Не удалось определить сотрудника",
        error.error || "Платформа не подтвердила сессию. Обновите страницу; если повторяется, откройте приложение по ссылке из Битрикс24."
      );
      return;
    }

    state.session = results[1].value;
    if (state.session && state.session.name) $("session-name").textContent = state.session.name;
    showView("view-funnels");
    loadFunnels();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
