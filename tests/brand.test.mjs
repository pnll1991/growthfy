import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initials, brandMark, contactLines, whatsappUrl, hueOf } from '../js/data/brand.js';

test('sello de la agencia: logo https o monograma estable', () => {
  assert.equal(initials('Impulso Digital'), 'ID'); assert.equal(initials('Growthfy'), 'GR'); assert.equal(initials(''), '?');
  assert.equal(brandMark({ name: 'Impulso Digital', logo_url: 'https://x.com/l.png' }).kind, 'logo');
  assert.equal(brandMark({ name: 'Impulso Digital', logo_url: 'http://x.com/l.png' }).kind, 'monogram', 'solo https');
  assert.equal(brandMark({ name: 'Impulso Digital' }).hue, hueOf('Impulso Digital'));
});
test('contacto del pie y WhatsApp', () => {
  assert.deepEqual(contactLines({ contact_email: 'a@b.com', contact_whatsapp: '+54 9 11 5555-0100', website: ' ' }), ['a@b.com', '+54 9 11 5555-0100']);
  assert.equal(whatsappUrl('+54 9 11 5555-0100', 'Hola'), 'https://wa.me/5491155550100?text=Hola'); assert.equal(whatsappUrl('12'), '');
});

import { contactErrors, brandChecklist } from '../js/data/brand.js';
test('contactErrors: todo es opcional y se valida lo escrito', () => {
  assert.deepEqual(contactErrors({}), {});
  assert.deepEqual(contactErrors({ contact_email: 'hola@impulso.digital', contact_whatsapp: '+54 9 11 5555-0100', contact_phone: '+54 11 5555-0100', website: 'https://impulso.digital', payment_link: 'https://mpago.la/abc' }), {});
  assert.ok(contactErrors({ contact_email: 'hola@' }).contact_email);
  assert.ok(contactErrors({ contact_email: 'a b@c.com' }).contact_email);
  assert.ok(contactErrors({ contact_whatsapp: '12345' }).contact_whatsapp, 'muy corto');
  assert.ok(contactErrors({ contact_whatsapp: '+54 9 11 5555-0100 ext 3' }).contact_whatsapp, 'letras');
  assert.ok(contactErrors({ contact_whatsapp: '12345678901234567' }).contact_whatsapp, 'más de 16 dígitos');
  assert.ok(contactErrors({ website: 'http://impulso.digital' }).website, 'solo https');
  assert.ok(contactErrors({ payment_link: 'mpago.la/abc' }).payment_link);
  assert.ok(contactErrors({ payment_instructions: 'x'.repeat(1001) }).payment_instructions);
  assert.deepEqual(contactErrors({ payment_instructions: 'x'.repeat(1000), document_footer: 'y'.repeat(200) }), {});
  assert.ok(contactErrors({ document_footer: 'y'.repeat(201) }).document_footer);
});
test('brandChecklist: qué falta para que los documentos se vean profesionales', () => {
  const c = brandChecklist({ contact_email: 'hola@x.com', contact_whatsapp: '', payment_instructions: 'CBU 123', logo_url: '' });
  assert.deepEqual(c.map(x => x.ok), [true, false, true, false]);
  assert.deepEqual(brandChecklist({ contact_email: 'mal', contact_phone: '+54 11 5555-0100', payment_link: 'https://p.ar', logo_url: 'https://x/l.png' }).map(x => x.ok), [false, true, true, true]);
});
