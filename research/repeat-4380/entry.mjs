// The Worker entry of the #4380 repeat, for approach A. The same file on every arm.
import runtime from '../../runtime/index-a-lean.js';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { gate } from './gate.mjs';
import { observe } from './observer.mjs';

export * from '../../runtime/index-a-lean.js';
// Spread first: queue and scheduled of the runtime stay. fetch is the gate's.
export default observe({ ...runtime, ...gate(runtime) }, LeanMysql);
