import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPage, escapeHtml, themeStyles } from '../src/index.ts';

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

test('shared task surfaces, actions and form controls provide consistent geometry', () => {
  const html = renderPage({ title: 'Title', heading: 'Heading', label: 'App',
    content: '<section class="surface"><button class="button primary">Continue</button><input class="field"></section>' });
  assert.match(html, /--radius:var\(--geist-surface-radius\)/);
  assert.match(html, /\.surface,\.panel\{border-radius:var\(--radius\);background:color-mix/);
  assert.match(html, /\.button\{[^}]*min-height:44px;[^}]*border-radius:999px/);
  assert.match(html, /\.icon-button\{[^}]*min-width:44px;min-height:44px/);
  assert.match(html, /\.field\{[^}]*min-height:44px;[^}]*border:1px solid var\(--control-border\);border-radius:var\(--radius\)/);
  assert.match(html, /\.button\.primary:hover:not\(:disabled\)\{background:var\(--fg\);opacity:\.85\}/);
  assert.match(html, /select,summary\):focus-visible/);
});

test('a standalone page can omit the optional label and its spacing', () => {
  const html=renderPage({title:'Configuration',heading:'Configuration',content:'<p>Body</p>'});
  assert.match(html, /<header><h1>Configuration<\/h1><\/header>/);
  assert.doesNotMatch(html, /<span class="page-label">/);
  assert.match(html, /header>h1:first-child\{margin-top:0\}/);
});

test('native pages use the single shared Geist palette in both color schemes', () => {
  const html = renderPage({title:'Test',heading:'Test',content:''});
  assert.ok(html.includes(themeStyles));
  assert.equal(html.split(themeStyles).length, 2);
  assert.match(themeStyles, /--geist-background:#fff;/);
  assert.match(themeStyles, /prefers-color-scheme:dark[\s\S]*--geist-background:#0a0a0a;/);
  assert.match(html, /--bg:var\(--geist-background\);--fg:var\(--geist-foreground\)/);
  assert.match(html, /--muted:var\(--geist-muted-foreground\);--surface:var\(--geist-muted\)/);
});
