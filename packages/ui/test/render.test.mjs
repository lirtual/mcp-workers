import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPage, escapeHtml } from '../src/index.ts';

test('renders one English accessible page with common responsive light and dark styles', () => {
  const html = renderPage({ title: 'Title', heading: 'Heading', label: 'App', content: '<p>Body</p>' });
  assert.match(html, /<!doctype html>[\s\S]*<html lang="en">/);
  assert.match(html, /<main><header>[\s\S]*<h1>Heading<\/h1>/);
  assert.match(html, /<body class="compact">/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /max-width:520px/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /\[hidden\]\{display:none!important\}/);
  assert.doesNotMatch(html, /<script|<link/);
});

test('escapes metadata, preserves trusted slots, and applies the same response nonce', () => {
  const value = 'A<&>"\'';
  const safe = 'A&lt;&amp;&gt;&quot;&#39;';
  assert.equal(escapeHtml(value), safe);
  const html = renderPage({ title: value, heading: value, label: value, width: 'wide',
    nonce: 'test-nonce', noReferrer: true, content: '<p>Trusted</p>', styles: 'p{margin:0}', script: 'void 0;' });
  assert.equal(html.split(safe).length - 1, 3);
  assert.match(html, /<body class="wide">/);
  assert.match(html, /<style nonce="test-nonce">[\s\S]*p\{margin:0\}<\/style>/);
  assert.match(html, /<script nonce="test-nonce">void 0;<\/script>/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /<p>Trusted<\/p>/);
});
