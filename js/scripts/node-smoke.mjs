// Local VM, read-only smoke. Run after npm run build against a populated fixture.
import { strict as assert } from 'node:assert';
import { DemandClient } from '../dist/demand.cjs';

const root = new URL(process.argv[2]);
assert.equal(root.protocol, 'http:');
assert.equal(root.hostname, '127.0.0.1');
assert.ok(root.port);
const { DCN_TEST_KEY: apiKey, DCN_TEST_ADDRESS: address, DCN_TEST_PROJECT: project } = process.env;
assert.ok(apiKey && address);
const height = Number(process.env.DCN_TEST_HEIGHT);
const client = new DemandClient({ baseUrl: root.origin + '/chain/contracts', apiKey, project });
const graph = await client.dependencies(address, {
  chain_id: 1, direction: 'out', from_block: height, to_block: height, quality: true,
});
const { covered_blocks, dual_blocks, static_edges, proxy_history, sources } = graph.quality;
assert.equal(covered_blocks, 1);
assert.equal(graph.complete, false);
console.log(JSON.stringify({
  covered_blocks, dual_blocks,
  observed: graph.edges.length, static: static_edges.length,
  samples: proxy_history.length, sources: sources.length,
}));
