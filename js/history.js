/**
 * Historial de deshacer/rehacer basado en instantáneas.
 * Cada estado es una copia (TypedArray u objeto) del documento antes del cambio.
 * Por defecto guarda 100 pasos (el requisito mínimo es 50).
 */
export class History {
  constructor(limit = 100) {
    this.limit = limit;
    this.undoStack = [];
    this.redoStack = [];
  }

  /** Guarda el estado previo a un cambio. Vacía la pila de rehacer. */
  push(state) {
    this.undoStack.push(state);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /** Devuelve el estado anterior (o null) y apila el actual para rehacer. */
  undo(current) {
    if (!this.undoStack.length) return null;
    this.redoStack.push(current);
    return this.undoStack.pop();
  }

  redo(current) {
    if (!this.redoStack.length) return null;
    this.undoStack.push(current);
    return this.redoStack.pop();
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
}
