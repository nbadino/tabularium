/**
 * Guard on the Konva API the canvas selection rests on.
 *
 * `getType()` is the NODE type, not the class: for every shape it is 'Shape'. Comparing it with
 * 'Rect'/'Line' — as `StudioCanvas.onMouseDown` did — is always false, and the result was that
 * pressing a transformer handle (which is a `Rect`) deselected the block: the handles vanished
 * and the resize never started. Hence the current rule, which looks not at the type but at the
 * identity: deselect only when the target IS the stage.
 *
 * The shapes are read from the prototypes and not from instances because building a `Konva.Shape`
 * wants a 2D canvas context, which jsdom does not have.
 */

import Konva from 'konva'
import { describe, expect, it } from 'vitest'

describe('Konva node types', () => {
  it('getType() says "Shape" for every shape, the class is told by getClassName()', () => {
    // `getType()` ritorna `nodeType`, `getClassName()` ritorna `className`.
    expect(Konva.Rect.prototype.nodeType).toBe('Shape')
    expect(Konva.Line.prototype.nodeType).toBe('Shape')
    expect(Konva.Rect.prototype.className).toBe('Rect')
    expect(Konva.Line.prototype.className).toBe('Line')
    expect(Konva.Node.prototype.getType).toBeTypeOf('function')
    expect(Konva.Node.prototype.getClassName).toBeTypeOf('function')
  })

  it('only the stage has nodeType "Stage"', () => {
    expect(Konva.Stage.prototype.nodeType).toBe('Stage')
    expect(Konva.Layer.prototype.nodeType).toBe('Layer')
    // The transformer is a Group: its handles are shapes like the others and no comparison by
    // class can tell them from a block.
    expect(Konva.Transformer.prototype.className).toBe('Transformer')
  })
})
