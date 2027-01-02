import { execFile } from "node:child_process";
import path from "node:path";
import type { LanFirewallStatus } from "@qouchpotato/protocol";
import { type BrokerClient, BrokerError, type BrokerFirewallPorts } from "../platform/broker-client.js";

/**
 * Windows firewall for "Handy koppeln": can other devices in the LAN reach the daemon, and if not, open it on the
 * user's request. Only the ports come from the configuration; names, program, profiles (never public) and the remote
 * side (local subnet) are fixed. System installs ask the broker, which already runs elevated. Installs for one user
 * have no such service, so Windows asks (UAC).
 */
export interface LanFirewall {
  /** Never throws; `unknown` if the rules cannot be read. */
  status(): Promise<LanFirewallStatus>;
  /** Creates the rules if they are missing. Throws {@link LanFirewallError}. */
  allow(): Promise<LanFirewallStatus>;
}

export class LanFirewallError extends Error {
  constructor(
    readonly code: "firewall_unsupported" | "firewall_declined" | "firewall_blocked" | "firewall_failed",
    message: string,
  ) {
    super(message);
    this.name = "LanFirewallError";
  }
}

const BLOCKED = "Eine andere Firewall-Regel von Windows blockiert QouchPotato. Bitte dort entfernen.";
const FAILED = "Die Firewall-Regel ließ sich nicht anlegen.";

/** No Windows firewall here, or the daemon only listens on this PC anyway. */
export class NoLanFirewall implements LanFirewall {
  async status(): Promise<LanFirewallStatus> {
    return { status: "unsupported", method: null };
  }

  async allow(): Promise<LanFirewallStatus> {
    throw new LanFirewallError("firewall_unsupported", "Hier gibt es keine Firewall-Regel zu setzen.");
  }
}

// ---------------------------------------------------------------------------
// System installs: broker
// ---------------------------------------------------------------------------

interface LanFirewallOptions {
  ports: () => BrokerFirewallPorts;
  log?: { info(message: string): void; warn(message: string): void };
}

export class BrokerLanFirewall implements LanFirewall {
  constructor(
    private readonly broker: Pick<BrokerClient, "getFirewallStatus" | "allowLanFirewall">,
    private readonly options: LanFirewallOptions,
  ) {}

  async status(): Promise<LanFirewallStatus> {
    try {
      const { api } = await this.broker.getFirewallStatus(this.options.ports());
      return { status: api === true ? "active" : api === false ? "missing" : "unknown", method: "broker" };
    } catch (e) {
      this.options.log?.warn(`[firewall] status not available: ${message(e)}`);
      return { status: "unknown", method: "broker" };
    }
  }

  async allow(): Promise<LanFirewallStatus> {
    let result: Record<string, unknown>;
    try {
      result = await this.broker.allowLanFirewall(this.options.ports());
    } catch (e) {
      this.options.log?.warn(`[firewall] ${message(e)}`);
      const code = e instanceof BrokerError ? e.code : "";
      throw new LanFirewallError(
        "firewall_failed",
        code === "unavailable" || code === "permission_denied"
          ? `${FAILED} Der Dienst QouchPotatoBroker antwortet nicht.`
          : FAILED,
      );
    }
    if (result["api"] === true) return { status: "active", method: "broker" };
    throw result["blocked"] === true
      ? new LanFirewallError("firewall_blocked", BLOCKED)
      : new LanFirewallError("firewall_failed", FAILED);
  }
}

// ---------------------------------------------------------------------------
// Installs for one user: PowerShell, elevated by the user
// ---------------------------------------------------------------------------

/** Same names as in `packaging/windows/QouchPotato.iss` and `Qp.Broker.FirewallRules` (fixed, for the uninstaller). */
export const API_RULE = "QouchPotato Daemon (TCP 8080)";
export const DISCOVERY_RULE = "QouchPotato mDNS (UDP 5353)";

const STATUS_TIMEOUT_MS = 15_000;
/** Windows itself closes an unanswered UAC prompt after two minutes. */
export const UAC_TIMEOUT_MS = 150_000;
/** ERROR_CANCELLED: the UAC prompt was declined. */
const UAC_DECLINED = 1223;

/** One `<name>\t<rule>` line per rule. `reg.exe` would garble user names with umlauts. */
const READ_RULES_SCRIPT = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$k=Get-Item -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules'",
  "foreach($n in $k.GetValueNames()){$n+[char]9+$k.GetValue($n)}",
].join(";");

/** Starts the arguments in {@link ELEVATED_ARGS_ENV} elevated and passes on the exit code (1223: declined). */
const ELEVATE_SCRIPT = [
  "$s=New-Object Diagnostics.ProcessStartInfo",
  "$s.FileName=$PSHOME+'\\powershell.exe'",
  "$s.Arguments=$env:QP_ELEVATED_ARGS",
  "$s.Verb='RunAs'",
  "$s.UseShellExecute=$true",
  "$s.WindowStyle='Hidden'",
  "try{$p=[Diagnostics.Process]::Start($s);$p.WaitForExit();exit $p.ExitCode}" +
    "catch{$e=$_.Exception;while($e){if($e -is [ComponentModel.Win32Exception]){exit $e.NativeErrorCode};" +
    "$e=$e.InnerException};exit 1}",
].join(";");

/**
 * The script that runs elevated. It contains nothing but the port numbers and the program of this process, the latter
 * as Base64, so no path can break out of its quotes. Modules are only loaded from the Windows folder: those of the
 * user must not run elevated. Must not contain double quotes (it is one argument of a command line).
 */
export function allowLanScript(program: string, ports: BrokerFirewallPorts): string {
  const tcp = tcpPorts(ports).join(",");
  const rule = (name: string, protocol: string, port: string): string =>
    `New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Action Allow -Protocol ${protocol} ` +
    `-LocalPort ${port} -Profile Private,Domain -RemoteAddress LocalSubnet -Program $p | Out-Null`;
  return [
    "$ErrorActionPreference='Stop'",
    "$env:PSModulePath=$PSHOME+'\\Modules'",
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(program, "utf8").toString("base64")}'))`,
    "try{" +
      // Only what Windows blocked by itself when its own dialog was dismissed; a block rule wins over ours.
      "Get-NetFirewallRule -Name 'TCP Query User*','UDP Query User*' -ErrorAction SilentlyContinue | " +
      "Where-Object {$_.Action -eq 'Block' -and ($_ | Get-NetFirewallApplicationFilter).Program -eq $p} | " +
      "Remove-NetFirewallRule",
    `Get-NetFirewallRule -DisplayName '${API_RULE}','${DISCOVERY_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    rule(API_RULE, "TCP", tcp),
    rule(DISCOVERY_RULE, "UDP", "5353"),
    "exit 0}catch{exit 1}",
  ].join(";");
}

function tcpPorts({ port, tlsPort }: BrokerFirewallPorts): number[] {
  const ports = [...new Set([port, ...(tlsPort === undefined ? [] : [tlsPort])])];
  for (const p of ports) {
    if (!Number.isInteger(p) || p < 1 || p > 65_535) throw new LanFirewallError("firewall_failed", FAILED);
  }
  return ports;
}

/**
 * Evaluates the stored rules (`v2.33|Action=Allow|Active=TRUE|Dir=In|…|`) like `Qp.Broker.FirewallRules.Evaluate`:
 * every port needs an inbound allow rule for private networks that covers `program`, and no block rule.
 */
export function evaluateFirewallRules(
  rules: readonly string[],
  program: string,
  ports: BrokerFirewallPorts,
  env: NodeJS.ProcessEnv = {},
): { api: boolean; blocked: boolean } {
  const expand = (s: string): string => s.replace(/%([^%]+)%/g, (all, name: string) => env[name] ?? all).toLowerCase();
  const active = rules
    .map((rule) => {
      const fields = rule.split("|");
      const values = (key: RegExp): string[] =>
        fields.filter((f) => key.test(f)).map((f) => f.slice(f.indexOf("=") + 1));
      return { has: (field: string) => fields.includes(field), values };
    })
    .filter(({ has, values }) => {
      const apps = values(/^App=/);
      return (
        has("Active=TRUE") &&
        has("Dir=In") &&
        // Only for a service, an app package or authenticated connections.
        values(/^(Svc|AppPkgId|PFN|Security)=/).length === 0 &&
        (apps.length === 0 || apps.some((a) => expand(a) === program.toLowerCase()))
      );
    });
  type Rule = (typeof active)[number];
  const inProfile = (r: Rule, ...names: string[]): boolean => {
    const profiles = r.values(/^Profile=/);
    return profiles.length === 0 || profiles.some((p) => names.includes(p));
  };
  const covers = (r: Rule, port: number): boolean => {
    const protocols = r.values(/^Protocol=/);
    const ranges = r.values(/^LPort[^=]*=/);
    return (
      (protocols.length === 0 || protocols.includes("6")) &&
      (ranges.length === 0 ||
        ranges.some((range) => {
          const [first, last = first] = range.split("-").map(Number);
          return first !== undefined && last !== undefined && first <= port && port <= last;
        }))
    );
  };
  const tcp = tcpPorts(ports);
  const allow = active.filter((r) => r.has("Action=Allow") && inProfile(r, "Private"));
  const block = active.filter((r) => r.has("Action=Block") && inProfile(r, "Private", "Domain"));
  const blocked = tcp.some((port) => block.some((r) => covers(r, port)));
  return { api: !blocked && tcp.every((port) => allow.some((r) => covers(r, port))), blocked };
}

export interface PowerShellResult {
  /** `null`: it did not run or was ended. */
  code: number | null;
  stdout: string;
}

export type FirewallPowerShell = (
  script: string,
  options: { timeoutMs: number; env?: Record<string, string> },
) => Promise<PowerShellResult>;

const runPowerShell: FirewallPowerShell = (script, { timeoutMs, env }) =>
  new Promise((resolve) => {
    const system = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32");
    execFile(
      path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, ...env },
      },
      (error, stdout) => resolve({ code: !error ? 0 : typeof error.code === "number" ? error.code : null, stdout }),
    );
  });

export interface ElevatedLanFirewallOptions extends LanFirewallOptions {
  /** Program the rules are for. Default: this `node.exe`. */
  program?: string;
  run?: FirewallPowerShell;
  env?: NodeJS.ProcessEnv;
}

export class ElevatedLanFirewall implements LanFirewall {
  private readonly program: string;
  private readonly run: FirewallPowerShell;
  /** Only one UAC prompt at a time. */
  private pending: Promise<LanFirewallStatus> | null = null;

  constructor(private readonly options: ElevatedLanFirewallOptions) {
    this.program = options.program ?? process.execPath;
    this.run = options.run ?? runPowerShell;
  }

  async status(): Promise<LanFirewallStatus> {
    const rules = await this.evaluate();
    return { status: rules === null ? "unknown" : rules.api ? "active" : "missing", method: "uac" };
  }

  allow(): Promise<LanFirewallStatus> {
    this.pending ??= this.elevate().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async evaluate(): Promise<{ api: boolean; blocked: boolean } | null> {
    const { code, stdout } = await this.run(READ_RULES_SCRIPT, { timeoutMs: STATUS_TIMEOUT_MS });
    const rules = stdout.split(/\r?\n/).flatMap((line) => {
      const tab = line.indexOf("\t");
      return tab === -1 ? [] : [line.slice(tab + 1)];
    });
    if (code !== 0 || rules.length === 0) {
      this.options.log?.warn(`[firewall] the rules cannot be read (exit code ${code})`);
      return null;
    }
    return evaluateFirewallRules(rules, this.program, this.options.ports(), this.options.env ?? process.env);
  }

  private async elevate(): Promise<LanFirewallStatus> {
    if ((await this.evaluate())?.api) return { status: "active", method: "uac" };
    const script = allowLanScript(this.program, this.options.ports());
    const { code } = await this.run(ELEVATE_SCRIPT, {
      timeoutMs: UAC_TIMEOUT_MS,
      env: { QP_ELEVATED_ARGS: `-NoProfile -NonInteractive -Command "${script}"` },
    });
    if (code === UAC_DECLINED) {
      throw new LanFirewallError("firewall_declined", "Die Windows-Abfrage (UAC) wurde abgelehnt.");
    }
    // The rules count, not the exit code.
    const rules = await this.evaluate();
    if (rules?.api) {
      this.options.log?.info("[firewall] opened for the local subnet");
      return { status: "active", method: "uac" };
    }
    this.options.log?.warn(`[firewall] the rule was not created (exit code ${code})`);
    throw rules?.blocked
      ? new LanFirewallError("firewall_blocked", BLOCKED)
      : new LanFirewallError("firewall_failed", FAILED);
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
