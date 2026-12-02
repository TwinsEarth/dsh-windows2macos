/** Native LangGraph adapter: a deterministic StateGraph subset with named refusals. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LANGGRAPH_CODE,
  createLangGraphAdapter,
  normalizeLangGraph,
  runLangGraph,
} from '../src/plugin/teams/langgraph-adapter.mjs';
import {
  getFrameworkAdapter,
  registerFrameworkAdapter,
  resetFrameworkAdaptersForTests,
  selectFramework,
} from '../src/plugin/teams/frameworks.mjs';

describe('langgraph adapter: graph normalization', () => {
  it('accepts node arrays and objects, and rejects an unknown edge target', () => {
    const asArray = normalizeLangGraph({
      entry: 'a',
      nodes: [{ id: 'a' }, { id: 'b', terminal: true }],
      edges: [{ from: 'a', to: 'b' }],
    });
    assert.equal(asArray.ok, true, JSON.stringify(asArray));
    assert.equal(asArray.nodes.size, 2);

    const asObject = normalizeLangGraph({ nodes: { a: {}, b: {} }, edges: [{ from: 'a', to: 'b' }] });
    assert.equal(asObject.ok, true);

    const broken = normalizeLangGraph({ nodes: ['a'], edges: [{ from: 'a', to: 'ghost' }] });
    assert.equal(broken.ok, false);
    assert.equal(broken.code, LANGGRAPH_CODE.GRAPH_INVALID);
  });
});

describe('langgraph adapter: execution', () => {
  it('runs a linear graph, merges handler state, and reports the final checkpoint', async () => {
    const result = await runLangGraph(
      {
        graph: {
          entry: 'draft',
          nodes: [{ id: 'draft' }, { id: 'review' }, { id: 'done', terminal: true }],
          edges: [
            { from: 'draft', to: 'review' },
            { from: 'review', to: 'done' },
          ],
        },
        state: { seed: 1 },
      },
      {
        handlers: {
          draft: ({ state }) => ({ text: `draft-${state.seed}` }),
          review: ({ state }) => ({ reviewed: state.text.length > 3 }),
          done: () => ({ finished: true }),
        },
      },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.visited, ['draft', 'review', 'done']);
    assert.equal(result.state.text, 'draft-1');
    assert.equal(result.state.reviewed, true);
    assert.equal(result.state.finished, true);
    assert.equal(result.steps, 3);
    assert.equal(result.checkpoint.next, null);
  });

  it('follows a conditional router and refuses a route that does not exist', async () => {
    const graph = {
      entry: 'classify',
      nodes: [{ id: 'classify' }, { id: 'fast', terminal: true }, { id: 'slow', terminal: true }],
      edges: [{ from: 'classify', router: 'byKind', routes: { easy: 'fast', hard: 'slow' } }],
    };
    const routed = await runLangGraph(
      { graph },
      {
        routers: { byKind: (state) => state.kind },
        handlers: {
          classify: ({ state }) => ({ kind: state.input === 'x' ? 'easy' : 'hard' }),
          fast: () => ({ lane: 'fast' }),
          slow: () => ({ lane: 'slow' }),
        },
        checkpoint: { state: { input: 'x' } },
      },
    );
    assert.equal(routed.ok, true, JSON.stringify(routed));
    assert.deepEqual(routed.visited, ['classify', 'fast']);

    const missingRoute = await runLangGraph(
      { graph },
      {
        routers: { byKind: (state) => state.kind },
        handlers: {
          classify: ({ state }) => ({ kind: state.input }),
          fast: () => ({}),
          slow: () => ({}),
        },
        checkpoint: { state: { input: 'unknown' } },
      },
    );
    assert.equal(missingRoute.ok, false);
    assert.equal(missingRoute.code, LANGGRAPH_CODE.ROUTE_NOT_FOUND);
  });

  it('honors declaration order when a conditional edge precedes a plain fallback', async () => {
    const graph = {
      entry: 'a',
      nodes: [{ id: 'a' }, { id: 'fast', terminal: true }, { id: 'fallback', terminal: true }],
      edges: [
        { from: 'a', router: 'byKind', routes: { easy: 'fast' } },
        { from: 'a', to: 'fallback' },
      ],
    };
    const routed = await runLangGraph(
      { graph },
      {
        routers: { byKind: (state) => state.kind },
        handlers: { a: () => ({ kind: 'easy' }), fast: () => ({}), fallback: () => ({}) },
      },
    );
    assert.equal(routed.ok, true, JSON.stringify(routed));
    assert.deepEqual(routed.visited, ['a', 'fast']);

    const fallback = await runLangGraph(
      { graph },
      {
        routers: { byKind: (state) => state.kind },
        handlers: { a: () => ({ kind: 'hard' }), fast: () => ({}), fallback: () => ({}) },
      },
    );
    assert.equal(fallback.ok, true, JSON.stringify(fallback));
    assert.deepEqual(fallback.visited, ['a', 'fallback']);
  });

  it('refuses a named router the caller did not supply', async () => {
    const result = await runLangGraph(
      {
        graph: {
          entry: 'a',
          nodes: [{ id: 'a' }, { id: 'b', terminal: true }],
          edges: [{ from: 'a', router: 'missingRouter', routes: { go: 'b' } }],
        },
      },
      { handlers: { a: () => ({ kind: 'go' }), b: () => ({}) } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, LANGGRAPH_CODE.ROUTE_NOT_FOUND);
    assert.equal(result.detail.router, 'missingRouter');
  });

  it('resumes from a checkpoint instead of replaying earlier nodes', async () => {
    const resumed = await runLangGraph(
      {
        graph: {
          entry: 'a',
          nodes: [{ id: 'a' }, { id: 'b', terminal: true }],
          edges: [{ from: 'a', to: 'b' }],
        },
      },
      {
        checkpoint: { next: 'b', state: { carried: 7 } },
        handlers: { a: () => ({ shouldNotRun: true }), b: ({ state }) => ({ carried: state.carried + 1 }) },
      },
    );
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual(resumed.visited, ['b']);
    assert.equal(resumed.state.carried, 8);
    assert.equal(resumed.state.shouldNotRun, undefined);
  });

  it('fails a node without a handler by name instead of degrading to builtin', async () => {
    const result = await runLangGraph(
      { graph: { entry: 'a', nodes: [{ id: 'a', handler: 'needsHandler' }] } },
      { handlers: {} },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, LANGGRAPH_CODE.HANDLER_REQUIRED);
    assert.deepEqual(result.detail, { node: 'a', handler: 'needsHandler' });
  });

  it('refuses a graph that cycles past its step limit', async () => {
    const result = await runLangGraph(
      {
        graph: {
          entry: 'a',
          max_steps: 4,
          nodes: [{ id: 'a' }, { id: 'b' }],
          edges: [
            { from: 'a', to: 'b' },
            { from: 'b', to: 'a' },
          ],
        },
      },
      { handlers: { a: () => ({}), b: () => ({}) } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, LANGGRAPH_CODE.CYCLE_GUARD);
    assert.equal(result.detail.limit, 4);
  });

  it('reports a throwing handler as HANDLER_FAILED with the node name', async () => {
    const result = await runLangGraph(
      { graph: { entry: 'a', nodes: [{ id: 'a', terminal: true }] } },
      {
        handlers: {
          a: () => {
            throw new Error('boom');
          },
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, LANGGRAPH_CODE.HANDLER_FAILED);
    assert.equal(result.detail.node, 'a');
    assert.match(result.detail.message, /boom/);
  });
});

describe('langgraph adapter: framework registration', () => {
  it('becomes runnable only after registration, and stays honest about handlers', () => {
    resetFrameworkAdaptersForTests();
    assert.equal(selectFramework({ requested: 'langgraph' }).runnable, false);
    const registered = registerFrameworkAdapter('langgraph', createLangGraphAdapter());
    assert.equal(registered.ok, true);
    const selected = selectFramework({ requested: 'langgraph' });
    assert.equal(selected.effective, 'langgraph');
    assert.equal(selected.runnable, true);
    const adapter = getFrameworkAdapter('langgraph');
    assert.equal(adapter.requires_handler, true);
    assert.equal(typeof adapter.run, 'function');
    resetFrameworkAdaptersForTests();
  });
});
