// ==UserScript==
// @name         GradeTally Canvas Grade Sync
// @namespace    https://gradetally.com
// @version      1.0.0
// @description  Adds a GradeTally bar to Canvas grades pages and opens a prefilled final-exam or GPA calculator. Runs entirely in your browser; nothing is uploaded.
// @author       GradeTally
// @match        *://*.instructure.com/courses/*/grades*
// @match        *://*.instructure.com/*/grades*
// @grant        none
// @run-at       document-idle
// @noframes
// @license      MIT
// ==/UserScript==

/**
 * Standalone userscript version of the GradeTally Canvas extension.
 *
 * Same parser and same banner as `browser-extension/content.js`, but with no
 * chrome.* APIs so it can be published to Greasy Fork as a single file. The
 * grades are encoded into the target URL only; no request leaves the browser.
 */
(function () {
  "use strict";

  var HANDOFF_PARAM = "gt";
  var CALCULATOR_BASE = "https://gradetally.com/calculators/";
  var BRAND = "#00695c";
  var BRAND_DARK = "#00564b";
  var HOST_ID = "gradetally-canvas-sync-host";
  var POLL_MS = 800;
  var POLL_LIMIT = 40;

  var attempts = 0;
  var dismissed = false;

  function clampPercent(value) {
    if (!Number.isFinite(value)) return null;
    return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
  }

  function parseScore(text) {
    if (!text) return null;
    var value = String(text)
      .replace(/\u00a0/g, " ")
      .trim();
    if (!value || value === "\u2014" || value === "-" || value === "--") return null;

    var fraction = value.match(/(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)/);
    if (fraction) {
      var earned = Number.parseFloat(fraction[1]);
      var possible = Number.parseFloat(fraction[2]);
      if (Number.isFinite(earned) && Number.isFinite(possible) && possible > 0) {
        return clampPercent((earned / possible) * 100);
      }
      return null;
    }

    var percent = value.match(/(-?\d+(?:\.\d+)?)\s*%/);
    if (percent) return clampPercent(Number.parseFloat(percent[1]));

    if (/^-?\d+(?:\.\d+)?$/.test(value)) return clampPercent(Number.parseFloat(value));
    return null;
  }

  function parseNumber(text) {
    if (!text) return null;
    var match = String(text).match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    var parsed = Number.parseFloat(match[0]);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function cleanLabel(text) {
    return String(text || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
  }

  /** "Homework (30%)" -> "Homework"; the weight is already sent as `w`. */
  function cleanGroupLabel(text) {
    return cleanLabel(String(text || "").replace(/\s*\(\s*\d+(?:\.\d+)?\s*%\s*\)\s*$/, ""));
  }

  /** "Homework 1 — Cell structure" already names its group, so do not repeat it. */
  function joinGroup(group, name) {
    if (!group) return name;
    var normalizedName = name.toLowerCase();
    var normalizedGroup = group.toLowerCase();
    if (normalizedName === normalizedGroup || normalizedName.indexOf(normalizedGroup) === 0) {
      return name;
    }
    return group + " — " + name;
  }

  function readCourseTitle() {
    var candidates = [
      ".course_title",
      "#course_name",
      ".ic-app-crumbs a[href*='/courses/']",
      "h1.course-title",
      "h1",
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var node = document.querySelector(candidates[i]);
      var label = node ? cleanLabel(node.textContent) : "";
      if (label) return label;
    }
    return document.title ? cleanLabel(document.title.split(":")[0]) : "";
  }

  function readCourseTotal() {
    var selectors = [
      "#grades_summary .course_grade .grade",
      ".course_grade .grade",
      "#final-grade .grade",
      "#submission_final-grade .grade",
    ];
    for (var i = 0; i < selectors.length; i += 1) {
      var node = document.querySelector(selectors[i]);
      var score = node ? parseScore(node.textContent) : null;
      if (score !== null) return score;
    }
    return null;
  }

  function readAssignments(table) {
    var rows = table.querySelectorAll("tr.student_assignment, tr.assignment");
    var assignments = [];
    var groupName = "";

    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (row.classList.contains("assignment_score_group")) {
        var groupTitle = row.querySelector("th.title, .title");
        groupName = groupTitle ? cleanGroupLabel(groupTitle.textContent) : groupName;
        continue;
      }

      var titleNode = row.querySelector("th.title, .title, td.title");
      var name = cleanLabel(titleNode ? titleNode.textContent : "");
      if (!name) continue;

      var gradeNode = row.querySelector("td.grade, .grade");
      var pointsNode = row.querySelector("td.points_possible, .points_possible");

      assignments.push({
        name: joinGroup(groupName, name),
        score: parseScore(gradeNode ? gradeNode.textContent : ""),
        pointsPossible: parseNumber(pointsNode ? pointsNode.textContent : ""),
        weight: null,
      });
    }

    return assignments;
  }

  function applyWeights(assignments) {
    var totalPoints = assignments.reduce(function (sum, assignment) {
      return sum + (assignment.pointsPossible || 0);
    }, 0);
    if (totalPoints <= 0) return assignments;

    return assignments.map(function (assignment) {
      var points = assignment.pointsPossible || 0;
      assignment.weight = Math.round((points / totalPoints) * 1000) / 10;
      return assignment;
    });
  }

  function scrape() {
    var table = document.querySelector("#grades_summary");
    if (!table)
      return { ok: false, reason: "no-grades-table", courses: [], title: readCourseTitle() };

    var assignments = applyWeights(readAssignments(table));
    var total = readCourseTotal();
    if (assignments.length === 0 && total === null) {
      return {
        ok: false,
        reason: "empty-grades-table",
        courses: [],
        title: readCourseTitle(),
      };
    }

    return {
      ok: true,
      title: readCourseTitle(),
      total: total,
      courses: assignments,
      detected: assignments.length,
      graded: assignments.filter(function (assignment) {
        return assignment.score !== null;
      }).length,
    };
  }

  function base64UrlEncode(text) {
    var bytes = new TextEncoder().encode(text);
    var binary = "";
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function buildCalculatorUrl(result, target) {
    var slug = target === "gpa" ? "gpa-calculator" : "final-grade-calculator";
    var payload = {
      v: 1,
      src: "canvas-userscript",
      title: result.title || undefined,
      total: typeof result.total === "number" ? result.total : null,
      courses: result.courses.slice(0, 40).map(function (course) {
        return { n: course.name, s: course.score, p: course.pointsPossible, w: course.weight };
      }),
    };
    return (
      CALCULATOR_BASE + slug + "?" + HANDOFF_PARAM + "=" + base64UrlEncode(JSON.stringify(payload))
    );
  }

  function ready() {
    var table = document.querySelector("#grades_summary");
    return table && table.querySelectorAll("tr.student_assignment").length > 0;
  }

  function waitForGrades(callback) {
    if (ready()) {
      callback();
      return;
    }
    if (attempts >= POLL_LIMIT) return;
    attempts += 1;
    window.setTimeout(function () {
      waitForGrades(callback);
    }, POLL_MS);
  }

  function removeBanner() {
    var host = document.getElementById(HOST_ID);
    if (host) host.remove();
  }

  function openCalculator(target) {
    var result = scrape();
    if (!result.ok) return;
    window.open(buildCalculatorUrl(result, target), "_blank", "noopener");
  }

  function buildBanner(result) {
    var host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText = "all: initial; position: fixed; inset: 0 0 auto 0; z-index: 2147483647;";

    var shadow = host.attachShadow({ mode: "open" });
    var wrapper = document.createElement("div");
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "GradeTally Canvas sync");
    wrapper.style.cssText = [
      "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif",
      "background: " + BRAND,
      "color: #ffffff",
      "padding: 10px 16px",
      "display: flex",
      "align-items: center",
      "gap: 12px",
      "flex-wrap: wrap",
      "box-shadow: 0 2px 10px rgba(0,0,0,0.28)",
      "font-size: 14px",
      "line-height: 1.4",
    ].join(";");

    var label = document.createElement("span");
    label.textContent =
      "GradeTally: Detected " +
      result.detected +
      " assignment" +
      (result.detected === 1 ? "" : "s") +
      " — Simulate Final Exam & GPA →";
    label.style.cssText = "flex: 1 1 320px; font-weight: 600; letter-spacing: 0.01em";

    var actions = document.createElement("span");
    actions.style.cssText = "display: flex; align-items: center; gap: 8px; flex-wrap: wrap";

    function actionButton(text, target, primary) {
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.style.cssText = [
        "font: inherit",
        "font-size: 13px",
        "font-weight: 600",
        "padding: 6px 12px",
        "border-radius: 6px",
        "cursor: pointer",
        "border: 1px solid " + (primary ? "transparent" : "rgba(255,255,255,0.55)"),
        "background: " + (primary ? "#ffffff" : "transparent"),
        "color: " + (primary ? BRAND_DARK : "#ffffff"),
      ].join(";");
      button.addEventListener("click", function () {
        openCalculator(target);
      });
      return button;
    }

    var close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Dismiss GradeTally banner");
    close.style.cssText = [
      "font: inherit",
      "font-size: 18px",
      "line-height: 1",
      "padding: 4px 8px",
      "border-radius: 6px",
      "border: 0",
      "background: transparent",
      "color: #ffffff",
      "cursor: pointer",
      "opacity: 0.85",
    ].join(";");
    close.addEventListener("click", function () {
      dismissed = true;
      removeBanner();
    });

    actions.appendChild(actionButton("Final exam", "final-grade", true));
    actions.appendChild(actionButton("GPA", "gpa", false));
    actions.appendChild(close);

    wrapper.appendChild(label);
    wrapper.appendChild(actions);
    shadow.appendChild(wrapper);
    return host;
  }

  function showBanner() {
    if (dismissed || document.getElementById(HOST_ID)) return;
    var result = scrape();
    if (!result.ok) return;
    document.documentElement.appendChild(buildBanner(result));
  }

  waitForGrades(showBanner);
})();
