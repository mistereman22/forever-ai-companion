// Translation parity, placeholder matching, locale normalization, and runtime scoping
// for both companion runtime messages (src/i18n.js) and app window dictionaries (src/app/ui/i18n/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LANGS, MAC, MESSAGES, normalizeLang, runInLang, t } from '../src/i18n.js';
import { I18N, I18N_MAC } from '../src/app/ui/i18n/index.js';

const placeholders = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');

test('normalizeLang maps Spanish, German, and English locales and returns null for unsupported ones', () => {
  for (const l of ['es', 'es-CL', 'es_MX', 'esES', 'ES-AR']) assert.equal(normalizeLang(l), 'es', l);
  for (const l of ['de', 'de-DE', 'de_DE', 'deDE', 'DE-AT']) assert.equal(normalizeLang(l), 'de', l);
  for (const l of ['en', 'en-US', 'enGB']) assert.equal(normalizeLang(l), 'en', l);
  for (const l of ['fr-FR', 'itIT', '', null]) assert.equal(normalizeLang(l), null, String(l));
});

test('runtime MESSAGES and MAC overlays exist in every language with matching placeholders', () => {
  for (const [label, dict] of [['MESSAGES', MESSAGES], ['MAC', MAC]]) {
    const enKeys = Object.keys(dict.en);
    assert.ok(enKeys.length > 0, `${label}.en is non-empty`);
    for (const lang of LANGS.filter((l) => l !== 'en')) {
      for (const key of enKeys) {
        assert.ok(Object.hasOwn(dict[lang], key) && dict[lang][key], `missing ${label}.${lang}.${key}`);
        assert.equal(placeholders(dict[lang][key]), placeholders(dict.en[key]), `placeholders differ in ${label}.${lang}.${key}`);
      }
      for (const key of Object.keys(dict[lang])) {
        assert.ok(Object.hasOwn(dict.en, key), `orphan key ${label}.${lang}.${key}`);
      }
    }
  }
});

test('app window I18N and I18N_MAC have full cross-language parity and valid overlay targets', () => {
  const enKeys = Object.keys(I18N.en);
  assert.ok(enKeys.length > 0);
  for (const lang of LANGS.filter((l) => l !== 'en')) {
    for (const key of enKeys) {
      assert.ok(Object.hasOwn(I18N[lang], key) && I18N[lang][key], `missing UI I18N.${lang}.${key}`);
      assert.equal(placeholders(I18N[lang][key]), placeholders(I18N.en[key]), `UI placeholders differ (${lang}): ${key}`);
    }
  }
  const macEnKeys = Object.keys(I18N_MAC.en);
  for (const lang of LANGS) {
    for (const key of Object.keys(I18N_MAC[lang])) {
      assert.ok(Object.hasOwn(I18N[lang], key), `I18N_MAC.${lang}.${key} has no base UI key`);
    }
    if (lang !== 'en') {
      for (const key of macEnKeys) {
        assert.ok(Object.hasOwn(I18N_MAC[lang], key) && I18N_MAC[lang][key], `missing I18N_MAC.${lang}.${key}`);
        assert.equal(placeholders(I18N_MAC[lang][key]), placeholders(I18N_MAC.en[key]), `I18N_MAC placeholders differ (${lang}): ${key}`);
      }
    }
  }
});

test('runInLang scopes translations, interpolates placeholders, and falls back safely for unknown keys', () => {
  const en = runInLang('en', () => t('tooSlow', { bin: 'codex' }));
  const es = runInLang('es', () => t('tooSlow', { bin: 'codex' }));
  const de = runInLang('de-DE', () => t('tooSlow', { bin: 'codex' }));
  assert.ok(en.includes('codex') && es.includes('codex') && de.includes('codex'));
  assert.notEqual(en, es);
  assert.notEqual(en, de);
  assert.equal(runInLang('fr', () => t('noSuchKey')), 'noSuchKey');
});
