// Stand-in for @forge/resolver: keeps the defined functions so the test can call them.
export default class Resolver {
  constructor() { this.defs = {}; }
  define(name, fn) { this.defs[name] = fn; }
  getDefinitions() { return this.defs; }
}
