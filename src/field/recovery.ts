import { bound, fields, key } from "../package/model.js";
import { intake, type Input, type Origin } from "../package/intake.js";
import { Directory, sources } from "../directory/index.js";
import { journey } from "../navigation/journeys.js";
import { exportRoute, importRoute, parseQuery, routeStamp, type Delivery } from "./edition.js";
import { digest } from "../package/archive.js";

export const RECOVERY_LIMIT = 1 * 1024 * 1024;
const DEVICES = 40;
const HELD = 24;

export type RecoveryStatus = "restorable" | "rerouted" | "blocked";
export type Conclusion = {
  device: string;
  status: RecoveryStatus;
  reason: string;
  previousArrival: number | null;
  currentArrival: number | null;
  sameRoute: boolean;
  changes: { installed: string[]; removed: string[]; renamed: { id: string; old: string; now: string }[] };
  delivery: { checksum: string; bytes: number; edition: Delivery } | null;
  evidence: { originsAvailable: number; originsMissing: number; missing: Origin[]; held: HeldBundle[] };
};
export type RecoveryCatalog = {
  version: "WFR1";
  allowance: number;
  spent: number;
  conclusions: Conclusion[];
  stamp: string;
};
type HeldBundle = { bundle: string; digest: string; bytes: number; damagedSections: (number | null)[] };
type Request = { device: string; held: string[]; edition: unknown };

function entry(raw: unknown, known: ReadonlySet<string>): Request {
  const row = fields(raw, ["device", "held", "edition"]);
  const device = key(row.device);
  if (!Array.isArray(row.held) || !row.held.length || row.held.length > HELD) {
    throw new RangeError("device must list the bundles it physically holds");
  }
  const held = row.held.map(item => key(item));
  if (new Set(held).size !== held.length) throw new RangeError("held bundle appears twice for " + device);
  for (const id of held) {
    if (!known.has(id)) throw new RangeError("held bundle " + id + " is not part of the manifest");
  }
  return { device, held, edition: row.edition };
}

export function recoveryRequests(raw: unknown, known: readonly string[]) {
  if (!Array.isArray(raw) || !raw.length || raw.length > DEVICES) {
    throw new RangeError("recovery request count outside limits");
  }
  const knownIds = new Set(known);
  const seen = new Set<string>();
  return raw.map(item => {
    const request = entry(item, knownIds);
    if (seen.has(request.device)) throw new RangeError("device appears twice in recovery set");
    seen.add(request.device);
    return request;
  });
}

function heldInventory(inputs: Input[]) {
  return inputs.map(file => {
    const loaded = intake([file]);
    return { bundle: file.id, digest: digest(file.bytes), bytes: file.bytes.length,
      damagedSections: loaded.files[0]!.issues.map(issue => issue.section) };
  });
}

function previousEdition(raw: unknown) {
  try {
    const parsed = importRoute(raw);
    if (!parsed.ok) return { ok: false as const, reason: parsed.reason };
    const edition = raw as Delivery;
    return { ok: true as const, edition, request: parseQuery((edition as { query: unknown }).query),
      route: parsed.route, origins: sources(parsed.origins) };
  } catch (error) {
    return { ok: false as const, reason: error instanceof Error ? error.message : "trial edition cannot be opened" };
  }
}

function blocked(request: Request, reason: string, held: HeldBundle[], previousArrival: number | null,
  totalOrigins: number, missing: Origin[] = []): Conclusion {
  return { device: request.device, status: "blocked", reason, previousArrival, currentArrival: null,
    sameRoute: false, changes: { installed: [], removed: [], renamed: [] }, delivery: null,
    evidence: { originsAvailable: totalOrigins - missing.length, originsMissing: missing.length, missing, held } };
}

function diffAgainst(past: { legs: { connection: string }[]; nodes: { id: string; title: string }[] },
  now: Extract<ReturnType<typeof journey>, { found: true }>) {
  const before = new Set(past.legs.map(leg => leg.connection));
  const after = new Set(now.legs.map(leg => leg.connection));
  const titles = new Map(past.nodes.map(node => [node.id, node.title]));
  return {
    installed: [...after].filter(id => !before.has(id)).sort(),
    removed: [...before].filter(id => !after.has(id)).sort(),
    renamed: now.nodes.filter(node => titles.has(node.id) && titles.get(node.id) !== node.title)
      .map(node => ({ id: node.id, old: titles.get(node.id)!, now: node.title })),
  };
}

async function recoverOne(request: Request, available: Input[], allowance: number): Promise<Conclusion> {
  const held = heldInventory(available);
  const prior = previousEdition(request.edition);
  if (!prior.ok) return blocked(request, "trial edition is not independently openable: " + prior.reason, held, null, 0);
  const state = intake(available);
  const directory = new Directory(state.items);
  const current = journey(directory, prior.request);
  const missing = prior.origins.filter(origin => {
    const file = available.find(row => row.id === origin.bundle);
    if (!file || file.bytes.length < origin.end) return true;
    return digest(file.bytes.subarray(origin.start, origin.end)) !== origin.hash;
  });

  if (!current.found) {
    return blocked(request, current.reason, held, prior.route.arrive, prior.origins.length, missing);
  }

  const sameRoute = routeStamp(current) === prior.edition.route;
  const changes = diffAgainst(prior.route, current);
  const exported = await exportRoute(directory, prior.request, allowance, async at => {
    const file = available.find(row => row.id === at.bundle);
    if (!file || file.bytes.length < at.end) return null;
    const slice = file.bytes.subarray(at.start, at.end);
    return digest(slice) === at.hash ? slice : null;
  });

  if (!exported.delivered) {
    return { device: request.device, status: "blocked",
      reason: "the planned route is known but no independent recovery fits the delivery budget: " + exported.reason,
      previousArrival: prior.route.arrive, currentArrival: current.arrive, sameRoute, changes, delivery: null,
      evidence: { originsAvailable: prior.origins.length - missing.length, originsMissing: missing.length, missing, held } };
  }
  const reopened = importRoute(exported.delivery);
  if (!reopened.ok || reopened.bytes !== exported.bytes) {
    throw new RangeError("recovery delivery for " + request.device + " failed its own independent import");
  }

  return {
    device: request.device,
    status: sameRoute ? "restorable" : "rerouted",
    reason: sameRoute ? "the original route is reproducible from the held originals"
      : "the held originals support a different valid route for the same journey",
    previousArrival: prior.route.arrive,
    currentArrival: current.arrive,
    sameRoute,
    changes,
    delivery: { checksum: exported.delivery.checksum, bytes: exported.bytes, edition: exported.delivery },
    evidence: { originsAvailable: prior.origins.length - missing.length, originsMissing: missing.length, missing, held },
  };
}

export async function recoverCatalog(catalog: Input[], raw: unknown, allowance: number) {
  bound(allowance, 1, RECOVERY_LIMIT, "single recovery delivery allowance");
  const requests = recoveryRequests(raw, catalog.map(file => file.id));
  const conclusions: Conclusion[] = [];
  let spent = 0;
  for (const request of requests) {
    const held = catalog.filter(file => request.held.includes(file.id));
    const room = Math.max(1, allowance - spent);
    const conclusion = await recoverOne(request, held, room);
    if (conclusion.delivery) spent += conclusion.delivery.bytes;
    conclusions.push(conclusion);
  }
  const payload = { allowance, spent, conclusions };
  return { version: "WFR1" as const, ...payload, stamp: digest(JSON.stringify(payload)) };
}
