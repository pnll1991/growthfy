import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFigure, formatFigure } from '../js/motion.js';

test('cifras: el valor final queda exactamente como lo escribió la vista', () => {
  for (const s of ['$ 1.234.567', '39,4 %', '≈ US$ 3.400', '12,5 h', '-1.200', '5', '+ $ 980']) assert.equal(formatFigure(parseFigure(s), 1), s);
});

test('cifras: los pasos intermedios respetan decimales y separador de miles', () => {
  assert.equal(formatFigure(parseFigure('$ 1.234.567'), 0.5), '$ 617.284');
  assert.equal(formatFigure(parseFigure('39,4 %'), 0.5), '19,7 %');
  assert.equal(formatFigure(parseFigure('$ 1.000'), 0), '$ 0');
  assert.equal(formatFigure(parseFigure('$ 2.000'), 0.5, [1000]), '$ 1.500');   // de la cifra anterior a la nueva
});

test('cifras: horas con dos puntos, fracciones y textos sin números no se animan', () => {
  assert.equal(parseFigure('1:30 h'), null);
  assert.equal(parseFigure('3/5'), null);
  assert.equal(parseFigure('Sin datos'), null);
  assert.equal(parseFigure(''), null);
});
