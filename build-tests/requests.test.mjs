import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import * as esm from '../lib/index.js';

const cjs = createRequire(import.meta.url)('../lib/index.cjs');
const apiKey = 'test-key';

function mockRequests(t, ...responses) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(request.method, 'GET');
    assert.equal(url.searchParams.get('format'), 'json');
    assert.equal(url.searchParams.get('api_key'), apiKey);
    url.searchParams.delete('format');
    url.searchParams.delete('api_key');
    requests.push([url.pathname, Object.fromEntries(url.searchParams)]);
    const response = responses.shift();
    assert.ok(response, 'Unexpected extra request');
    return response;
  });
  return requests;
}

function page(offset, total, results) {
  return Response.json({
    status_code: 1,
    limit: 2,
    offset,
    number_of_page_results: results.length,
    number_of_total_results: total,
    results,
  });
}

for (const [format, ComicVine, errors] of [
  ['ESM', esm.default, esm],
  ['CommonJS', cjs, cjs],
]) {
  test(`${format} retrieves publishers and issues with selected fields`, async (t) => {
    const client = new ComicVine({ apiKey });
    const requests = mockRequests(
      t,
      Response.json({
        status_code: 1,
        results: { id: 7, location_city: 'Bath' },
      }),
      Response.json({ status_code: 1, results: { id: 8, issue_number: '12' } }),
    );

    assert.deepEqual(
      await client.publisher.retrieve(7, { fieldList: ['id', 'locationCity'] }),
      { id: 7, locationCity: 'Bath' },
    );
    assert.deepEqual(
      await client.issue.retrieve(8, { fieldList: ['id', 'issueNumber'] }),
      { id: 8, issueNumber: '12' },
    );
    assert.deepEqual(requests, [
      ['/api/publisher/4010-7', { field_list: 'id,location_city' }],
      ['/api/issue/4000-8', { field_list: 'id,issue_number' }],
    ]);
  });

  test(`${format} returns publisher pages and their metadata`, async (t) => {
    const client = new ComicVine({ apiKey });
    const requests = mockRequests(
      t,
      page(0, 3, [{ id: 1 }, { id: 2 }]),
      page(2, 3, [{ id: 3 }]),
    );
    const first = await client.publisher.list({ limit: 2 });
    const last = await client.publisher.list({
      limit: first.limit,
      offset: first.offset + first.numberOfPageResults,
    });

    assert.deepEqual(
      [...first.data, ...last.data],
      [{ id: 1 }, { id: 2 }, { id: 3 }],
    );
    assert.equal(
      last.offset + last.numberOfPageResults,
      last.numberOfTotalResults,
    );
    assert.deepEqual(requests, [
      ['/api/publishers', { limit: '2' }],
      ['/api/publishers', { limit: '2', offset: '2' }],
    ]);
  });

  test(`${format} preserves the issue query while iterating from an offset`, async (t) => {
    const client = new ComicVine({ apiKey });
    const requests = mockRequests(
      t,
      page(1, 6, [{ issue_number: '2' }, { issue_number: '3' }]),
      page(3, 6, [{ issue_number: '4' }]),
      page(4, 6, [{ issue_number: '5' }, { issue_number: '6' }]),
    );
    const numbers = [];
    for await (const issue of client.issue.list({
      fieldList: ['issueNumber'],
      filter: { name: 'Special Edition' },
      sort: { field: 'id', direction: 'asc' },
      limit: 2,
      offset: 1,
    })) {
      numbers.push(issue.issueNumber);
    }

    assert.deepEqual(numbers, ['2', '3', '4', '5', '6']);
    assert.deepEqual(
      requests,
      ['1', '3', '4'].map((offset) => [
        '/api/issues',
        {
          field_list: 'issue_number',
          filter: 'name:Special Edition',
          sort: 'id:asc',
          limit: '2',
          offset,
        },
      ]),
    );
  });

  test(`${format} stops on an empty page even if more results were expected`, async (t) => {
    const client = new ComicVine({ apiKey });
    const requests = mockRequests(t, page(0, 4, []));
    const issues = [];
    for await (const issue of client.issue.list({ limit: 2 })) {
      issues.push(issue);
    }
    assert.deepEqual(issues, []);
    assert.equal(requests.length, 1);
  });

  test(`${format} exposes HTTP and later-page API errors`, async (t) => {
    const client = new ComicVine({ apiKey });
    const requests = mockRequests(
      t,
      Response.json({ message: 'Unauthorized' }, { status: 401 }),
      page(0, 3, [{ id: 1 }, { id: 2 }]),
      Response.json({ status_code: 104, error: 'Invalid filter' }),
    );
    await assert.rejects(
      client.publisher.retrieve(7),
      errors.ComicVineUnauthorizedError,
    );
    const ids = [];
    await assert.rejects(async () => {
      for await (const issue of client.issue.list({ limit: 2 })) {
        ids.push(issue.id);
      }
    }, errors.ComicVineFilterError);
    assert.deepEqual(ids, [1, 2]);
    assert.deepEqual(requests.at(-1), [
      '/api/issues',
      { limit: '2', offset: '2' },
    ]);
  });
}
