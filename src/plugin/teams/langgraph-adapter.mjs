/**
 * Native LangGraph adapter: a deterministic StateGraph subset, no Python and no network.
 *
 * The Teams V2 registry accepts any host-provided `run(step, context)`. This module is the adapter
 * that can ship in-process: it executes a declarative graph (nodes, edges, one conditional router,
 * checkpoint, cycle guard) over handlers the caller supplies. It is honest about the boundary — it
 * is not LangGraph's Python runtime, and a graph step without a handler fails by name instead of
 * pretending to run. That is why `runnable: true` means "the adapter is installed", while execution
 * still needs `context.handlers`.
 *
 * Contract: `run(step, context) -> {ok, output}` so `registerFrameworkAdapter('langgraph', adapter)`
 * accepts it unchanged.
 */

export const LANGGRAPH_ADAPTER_VERSION = '1.0.0';

export const LANGGRAPH_CODE = Object.freeze({
  GRAPH_INVALID: 'LANGGRAPH_GRAPH_INVALID',
  HANDLER_REQUIRED: 'LANGGRAPH_HANDLER_REQUIRED',
  HANDLER_FAILED: 'LANGGRAPH_HANDLER_FAILED',
  ROUTE_NOT_FOUND: 'LANGGRAPH_ROUTE_NOT_FOUND',
  CYCLE_GUARD: 'LANGGRAPH_CYCLE_GUARD',
});

const fail = (code, detail) => ({ ok: false, framework: 'langgraph', code, detail });
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const MAX_STEPS_CEILING = 256;

/**
 * Normalize a graph specification. Two spellings are accepted because plans are JSON:
 *   nodes: [{id, handler?, terminal?}]  or  {id: {handler?, terminal?}}
 *   edges: [{from, to}] | [{from, router, routes}]
 * Edges are kept in declaration order; the first applicable edge wins, so a graph is deterministic.
 *
 * @param {unknown} spec
 * @returns {{ok:true, entry:string, nodes:Map<string,object>, edges:object[], maxSteps:number, state:object}|{ok:false, code:string, detail:any}}
 */
export function normalizeLangGraph(spec) {
  if (!isRecord(spec)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'graph must be an object' });

  const nodes = new Map();
  const rawNodes = spec.nodes;
  if (Array.isArray(rawNodes)) {
    for (const raw of rawNodes) {
      const id = text(isRecord(raw) ? raw.id : raw);
      if (id === null) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'node id missing' });
      if (nodes.has(id)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'duplicate node', node: id });
      nodes.set(id, {
        id,
        handler: text(isRecord(raw) ? raw.handler : null),
        terminal: isRecord(raw) ? raw.terminal === true : false,
      });
    }
  } else if (isRecord(rawNodes)) {
    for (const [key, raw] of Object.entries(rawNodes)) {
      const id = text(key);
      if (id === null) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'node id missing' });
      nodes.set(id, {
        id,
        handler: text(isRecord(raw) ? raw.handler : null),
        terminal: isRecord(raw) ? raw.terminal === true : false,
      });
    }
  } else {
    return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'nodes must be an array or object' });
  }
  if (nodes.size === 0) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'graph has no nodes' });

  const entry = text(spec.entry) ?? [...nodes.keys()][0];
  if (!nodes.has(entry)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'entry is not a node', entry });

  const rawEdges = spec.edges ?? [];
  if (!Array.isArray(rawEdges)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'edges must be an array' });
  const edges = [];
  for (const raw of rawEdges) {
    if (!isRecord(raw)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'edge must be an object' });
    const from = text(raw.from);
    if (from === null || !nodes.has(from)) {
      return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'edge.from is not a node', from: raw.from ?? null });
    }
    if (raw.router !== undefined) {
      const routes = raw.routes;
      if (!isRecord(routes) || Object.keys(routes).length === 0) {
        return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'conditional edge needs routes', from });
      }
      for (const [key, target] of Object.entries(routes)) {
        if (text(target) === null || !nodes.has(text(target))) {
          return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'route target is not a node', from, key, target });
        }
      }
      if (typeof raw.router !== 'function' && text(raw.router) === null) {
        return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'router must be a function or a handler name', from });
      }
      edges.push({
        from,
        router: raw.router,
        routes: Object.fromEntries(Object.entries(routes).map(([key, target]) => [key, text(target)])),
      });
      continue;
    }
    const to = text(raw.to);
    if (to === null || !nodes.has(to)) {
      return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'edge.to is not a node', from, to: raw.to ?? null });
    }
    edges.push({ from, to });
  }

  const finish = Array.isArray(spec.finish) ? spec.finish.map((value) => text(value)).filter(Boolean) : [];
  for (const id of finish) {
    if (!nodes.has(id)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'finish is not a node', node: id });
    nodes.get(id).terminal = true;
  }

  const rawMax = Number(spec.max_steps ?? spec.maxSteps ?? 32);
  const maxSteps = Number.isFinite(rawMax) ? Math.max(1, Math.min(MAX_STEPS_CEILING, Math.floor(rawMax))) : 32;
  const state = isRecord(spec.state) ? { ...spec.state } : {};
  return { ok: true, entry, nodes, edges, maxSteps, state };
}

function nextNode(graph, current, state, output) {
  if (typeof output?.next === 'string' && output.next.trim() !== '') {
    const next = output.next.trim();
    if (!graph.nodes.has(next)) return { ok: false, code: LANGGRAPH_CODE.GRAPH_INVALID, detail: { reason: 'handler returned an unknown next node', next } };
    return { ok: true, next };
  }
  const from = graph.edges.filter((edge) => edge.from === current);
  if (from.length === 0) return { ok: true, next: null };
  // Declaration order is the contract: a conditional edge declared before a plain fallback gets the
  // first chance to match, and an unmatched router falls through to the next declared edge.
  let last = null;
  for (const edge of from) {
    if (edge.to !== undefined) return { ok: true, next: edge.to };
    const router = edge.router;
    if (typeof router !== 'function') {
      return { ok: false, code: LANGGRAPH_CODE.ROUTE_NOT_FOUND, detail: { node: current, router: String(router), reason: 'router not supplied' } };
    }
    let key;
    try {
      key = router(state, { output, node: current });
    } catch (error) {
      return { ok: false, code: LANGGRAPH_CODE.ROUTE_NOT_FOUND, detail: { node: current, message: error instanceof Error ? error.message : String(error) } };
    }
    const routeKey = text(key);
    const target = routeKey === null ? undefined : edge.routes[routeKey];
    if (target !== undefined) return { ok: true, next: target };
    last = { edge, route: key ?? null };
  }
  const conditional = from.find((edge) => edge.router !== undefined);
  if (conditional === undefined) return { ok: true, next: null };
  return {
    ok: false,
    code: LANGGRAPH_CODE.ROUTE_NOT_FOUND,
    detail: { node: current, route: last?.route ?? null, available: Object.keys(conditional.routes) },
  };
}

/**
 * Execute a graph. Handlers receive `{step, context, state, node}` and return either a partial state
 * object or `{state, next}` where `next` names the following node explicitly.
 *
 * @param {object} step  `{graph, state?, handlers?, max_steps?}`
 * @param {{handlers?: Record<string,Function>, routers?: Record<string,Function>, checkpoint?: {next?:string,state?:object}, maxSteps?: number}} [context]
 * @returns {Promise<object>}
 */
export async function runLangGraph(step = {}, context = {}) {
  const graph = normalizeLangGraph(step?.graph ?? step?.state_graph ?? null);
  if (graph.ok !== true) return graph;

  const handlers = isRecord(context?.handlers) ? context.handlers : isRecord(step?.handlers) ? step.handlers : {};
  const routers = isRecord(context?.routers) ? context.routers : {};
  const checkpoint = isRecord(context?.checkpoint) ? context.checkpoint : null;
  const start = text(checkpoint?.next) ?? graph.entry;
  if (!graph.nodes.has(start)) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'checkpoint points at an unknown node', next: start });
  const limit = Number.isFinite(Number(context?.maxSteps))
    ? Math.max(1, Math.min(MAX_STEPS_CEILING, Math.floor(Number(context.maxSteps))))
    : graph.maxSteps;

  let state = {
    ...graph.state,
    ...(isRecord(checkpoint?.state) ? checkpoint.state : {}),
    ...(isRecord(step?.state) ? step.state : {}),
  };
  // A router named by a string is looked up in the caller's table; a function router travels in the
  // graph object itself. Neither is serialized into the ledger.
  const resolvedGraph = {
    ...graph,
    edges: graph.edges.map((edge) =>
      typeof edge.router === 'string' ? { ...edge, router: routers[edge.router] ?? edge.router } : edge,
    ),
  };

  const visited = [];
  const outputs = [];
  let current = start;
  while (current !== null) {
    if (visited.length >= limit) {
      return fail(LANGGRAPH_CODE.CYCLE_GUARD, { limit, visited, next: current });
    }
    const node = graph.nodes.get(current);
    if (node === undefined) return fail(LANGGRAPH_CODE.GRAPH_INVALID, { reason: 'unknown node', node: current });
    const handlerName = node.handler ?? current;
    const handler = handlers[handlerName];
    if (typeof handler !== 'function') {
      return fail(LANGGRAPH_CODE.HANDLER_REQUIRED, { node: current, handler: handlerName });
    }
    let output;
    try {
      output = await handler({ step, context, state: { ...state }, node: current });
    } catch (error) {
      return fail(LANGGRAPH_CODE.HANDLER_FAILED, {
        node: current,
        handler: handlerName,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    visited.push(current);
    outputs.push(output);
    if (isRecord(output)) {
      const patch = isRecord(output.state) ? output.state : output;
      const { next: _ignored, ...rest } = patch;
      if (isRecord(rest) && Object.keys(rest).length > 0) state = { ...state, ...rest };
    }
    if (node.terminal === true) {
      current = null;
      break;
    }
    const moved = nextNode(resolvedGraph, current, state, output);
    if (moved.ok !== true) return moved;
    current = moved.next;
  }

  return {
    ok: true,
    framework: 'langgraph',
    adapter_version: LANGGRAPH_ADAPTER_VERSION,
    output: outputs.length === 0 ? null : outputs[outputs.length - 1],
    state,
    visited,
    steps: visited.length,
    checkpoint: { next: current, state, steps: visited.length },
  };
}

/**
 * Adapter object accepted by `registerFrameworkAdapter('langgraph', ...)`.
 * `requires_handler` is part of the public shape: a caller that sees `runnable: true` still has to
 * supply handlers before a graph can execute.
 */
export function createLangGraphAdapter() {
  return {
    name: 'langgraph',
    version: LANGGRAPH_ADAPTER_VERSION,
    runnable: true,
    requires_handler: true,
    capabilities: ['dag', 'state', 'checkpoint', 'conditional-router', 'cycle-guard'],
    normalize: normalizeLangGraph,
    run: runLangGraph,
  };
}
