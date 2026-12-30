#!/usr/bin/env node
/**
 * @desc 校验 build_project_mihomo_config.cjs 生成的 mihomo(Clash) YAML：静态检查规则区（唯一且置尾的 MATCH 规则、mixed-port 不占用 Clash Verge 的 7897、无折叠/重复规则行、含 proxy-providers 等），可选再调 mihomo -t 做真实语法校验
 * @usage node _experiments/project_proxy_lab/validate_project_mihomo_config.cjs --config=./output/project-mihomo.yaml --match=PROJECT_PROXY --mihomo-bin=.\bin\mihomo.exe
 * @keywords mihomo clash 配置校验 MATCH规则
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const LAB_ROOT = __dirname;
const DEFAULT_ALLOWED_MATCH_TARGETS = ["DIRECT", "PROJECT_PROXY"];

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq === -1) {
      args[body] = true;
    } else {
      args[body.slice(0, eq)] = body.slice(eq + 1);
    }
  }
  return args;
}

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getAllowedMatchTargets(args) {
  // 默认允许两种模式：
  // 1. MATCH,DIRECT：严格白名单分流模式
  // 2. MATCH,PROJECT_PROXY：当前稳定优先模式，未匹配流量兜底走项目代理
  // 如果调用方传 --expected-match-target=PROJECT_PROXY，则只允许指定模式。
  // 如果调用方传 --allowed-match-targets=DIRECT,PROJECT_PROXY，则按传入列表允许。
  if (args["expected-match-target"]) {
    return [String(args["expected-match-target"]).trim()].filter(Boolean);
  }
  if (args["match"]) {
    return [String(args["match"]).trim()].filter(Boolean);
  }
  if (args["allowed-match-targets"]) {
    const targets = splitCsv(args["allowed-match-targets"]);
    return targets.length ? targets : DEFAULT_ALLOWED_MATCH_TARGETS;
  }
  return DEFAULT_ALLOWED_MATCH_TARGETS;
}

function extractRules(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^rules:\s*$/.test(line));
  if (start === -1) {
    throw new Error("Missing top-level rules: section");
  }

  const rules = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^[^\s#]/.test(line)) break;
    if (!line.startsWith("  - ")) {
      throw new Error(`Invalid rule indentation at line ${index + 1}: ${line}`);
    }
    rules.push({ lineNumber: index + 1, value: line.slice(4).trim() });
  }

  if (!rules.length) {
    throw new Error("rules: section has no list items");
  }
  return rules;
}

function countNeedle(text, needle) {
  return text.split(needle).length - 1;
}

function extractIndentedList(text, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^  ${key}:\\s*$`).test(line));
  if (start === -1) return [];

  const values = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^    -\s+/.test(line)) {
      values.push(line.replace(/^    -\s+/, "").trim());
      continue;
    }
    if (line.trim() && !/^\s{4,}/.test(line)) break;
  }
  return values;
}

function validateStatic(configPath, text, options) {
  const errors = [];
  const warnings = [];

  const mixedPort = text.match(/^mixed-port:\s*(\d+)\s*$/m);
  if (!mixedPort) {
    errors.push("Missing mixed-port");
  } else if (Number(mixedPort[1]) === 7897 && !options.allowClashPort) {
    errors.push("mixed-port 7897 is reserved for Clash Verge");
  }

  if (!/^external-controller:\s*"127\.0\.0\.1:\d+"\s*$/m.test(text)) {
    warnings.push("external-controller is not the expected 127.0.0.1:<port> form");
  }

  let rules = [];
  try {
    rules = extractRules(text);
  } catch (error) {
    errors.push(error.message);
  }

  const allowedMatchTargets = options.allowedMatchTargets || DEFAULT_ALLOWED_MATCH_TARGETS;
  const allowedMatchRules = new Set(allowedMatchTargets.map((target) => `MATCH,${target}`));

  const matchRules = rules.filter((rule) => /^MATCH,/.test(rule.value));
  if (matchRules.length !== 1) {
    errors.push(
      `Expected exactly one MATCH rule, found ${matchRules.length}` +
        (matchRules.length ? `: ${matchRules.map((rule) => rule.value).join(" | ")}` : "")
    );
  } else {
    const matchRule = matchRules[0];

    if (!allowedMatchRules.has(matchRule.value)) {
      errors.push(
        `Unexpected MATCH rule at line ${matchRule.lineNumber}: ${matchRule.value}. ` +
          `Expected one of: ${Array.from(allowedMatchRules).join(" | ")}`
      );
    }

    if (rules[rules.length - 1] !== matchRule) {
      errors.push(`MATCH rule must be the final rule, found at line ${matchRule.lineNumber}`);
    }
  }

  for (const rule of rules) {
    if (countNeedle(rule.value, "DOMAIN-SUFFIX,") > 1) {
      errors.push(`Multiple DOMAIN-SUFFIX entries on one rule line ${rule.lineNumber}`);
    }

    if (countNeedle(rule.value, "MATCH,") > 1) {
      errors.push(`Multiple MATCH entries on one rule line ${rule.lineNumber}`);
    }

    if (rule.value.includes("MATCH,") && !/^MATCH,/.test(rule.value)) {
      errors.push(`MATCH is mixed with another rule on line ${rule.lineNumber}`);
    }

    if (/\s+-\s+/.test(rule.value)) {
      errors.push(`Possible collapsed YAML list item on line ${rule.lineNumber}`);
    }
  }

  if (!text.includes("proxy-providers:")) {
    errors.push("Missing proxy-providers section");
  }

  if (!/^  enhanced-mode:\s*fake-ip\s*$/m.test(text)) {
    errors.push("DNS enhanced-mode must be fake-ip for provider endpoint resolution");
  }

  const providerNameservers = extractIndentedList(text, "proxy-server-nameserver");
  // Only accept a complete known pair. Do not mix resolvers across the two profiles.
  const allowedPairs = [
    ["https://query.nmsls.pub/dns-query", "tls://query.nmsls.pub:8453"],
    ["223.5.5.5", "119.29.29.29"],
  ];
  if (!allowedPairs.some(pair => providerNameservers.length === pair.length &&
      pair.every(server => providerNameservers.includes(server)))) {
    errors.push("proxy-server-nameserver must match one complete approved DNS pair");
  }

  if (!text.includes("PROJECT_US_AUTO")) {
    warnings.push("US preferred proxy group PROJECT_US_AUTO was not found");
  }

  return { configPath, errors, warnings, rulesChecked: rules.length };
}

function runMihomoTest(mihomoBin, configPath) {
  const resolved = path.resolve(LAB_ROOT, mihomoBin);
  if (!fs.existsSync(resolved)) {
    throw new Error(`mihomo binary not found: ${resolved}`);
  }

  const configDir = path.dirname(configPath);
  const result = spawnSync(resolved, ["-d", configDir, "-t", "-f", configPath], {
    cwd: configDir,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });

  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const configPath = path.resolve(LAB_ROOT, args.config || path.join("output", "project-mihomo.yaml"));
  const text = fs.readFileSync(configPath, "utf8");
  const allowedMatchTargets = getAllowedMatchTargets(args);

  const report = validateStatic(configPath, text, {
    allowClashPort: Boolean(args["allow-clash-port"]),
    allowedMatchTargets,
  });

  for (const warning of report.warnings) {
    console.warn(`[project-proxy-lab] WARN: ${warning}`);
  }

  if (report.errors.length) {
    for (const error of report.errors) {
      console.error(`[project-proxy-lab] ERROR: ${error}`);
    }
    process.exit(1);
  }

  console.log(`[project-proxy-lab] static validation passed: ${report.rulesChecked} rules checked`);
  console.log(`[project-proxy-lab] allowed MATCH targets: ${allowedMatchTargets.join(", ")}`);

  const mihomoBin = args["mihomo-bin"] || process.env.MIHOMO_BIN;
  if (!mihomoBin) {
    console.log("[project-proxy-lab] mihomo -t skipped: pass --mihomo-bin=.\\bin\\mihomo.exe when ready");
    return;
  }

  const mihomo = runMihomoTest(mihomoBin, configPath);
  if (mihomo.stdout.trim()) console.log(mihomo.stdout.trim());
  if (mihomo.stderr.trim()) console.error(mihomo.stderr.trim());

  if (mihomo.error) {
    console.error(`[project-proxy-lab] mihomo -t could not start: ${mihomo.error.message}`);
    process.exit(1);
  }

  if (mihomo.status !== 0) {
    const suffix = mihomo.signal ? `, signal ${mihomo.signal}` : "";
    console.error(`[project-proxy-lab] mihomo -t failed with exit code ${mihomo.status}${suffix}`);
    process.exit(mihomo.status || 1);
  }

  console.log("[project-proxy-lab] mihomo -t passed");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[project-proxy-lab] ERROR: ${error.message}`);
    process.exit(1);
  }
}
