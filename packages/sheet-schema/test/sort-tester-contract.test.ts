/**
 * The 10 sort cases a blind tester wrote against planRowSort for release 165 (7 Dec 2026), from the stated
 * behaviour alone, without reading the planner or its tests. Kept as written.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { a1ToCanonical, canonicalToA1, cellKey, createEmptySnapshot, evaluateSheet, planRowSort, rewriteDeletedRangeEndpoints, shiftFormulaRefs, type SheetSnapshotV1 } from '../src/index.js';
function sheet(data: Array<Array<string|number|boolean|undefined>>) {
 const s=createEmptySnapshot(data.length,4);
 data.forEach((row,r)=>row.forEach((v,c)=>{if(v!==undefined)s.cells[cellKey(s.rows[r]!,s.cols[c]!)]=typeof v==='string'&&v.startsWith('=')?a1ToCanonical(v,s.rows,s.cols):v;}));return s;
}
function sort(s:SheetSnapshotV1,direction:'asc'|'desc'='asc',pinnedCount=1) {
 const p=planRowSort({snapshot:s,values:evaluateSheet(s).values,colId:s.cols[0]!,direction,pinnedCount});
 return {...s,rows:p.rows,cells:{...s.cells,...p.formulaUpdates}};
}
function text(s:SheetSnapshotV1,id:string,col=1) {return canonicalToA1(String(s.cells[cellKey(id,s.cols[col]!)]),new Map(s.rows.map((r,i)=>[r,i])),new Map(s.cols.map((c,i)=>[c,i])));}
test('whole rows and mixed references',()=>{
 const s=sheet([['header'],[30,'=A2+$A2+A$2+$A$2',17],[10,'=A3*2',19],[20,'=A4*2',23]]),n=sort(s);
 assert.deepEqual(n.rows,[0,2,3,1].map(i=>s.rows[i]));
 assert.equal(text(n,s.rows[1]!), '=A4+$A4+A$2+$A$2'); assert.equal(text(n,s.rows[2]!), '=A2*2');
 assert.equal(n.cells[cellKey(n.rows[3]!,n.cols[2]!)],17);
 assert.equal(evaluateSheet(n).values[cellKey(s.rows[2]!,s.cols[1]!)]?.v,20);
});
test('unmoved total and lookup retain text and calculated value',()=>{
 const s=sheet([['header'],[3,30],[1,10],[2,20],[],['Total','=SUM(B2:B4)','=VLOOKUP(2,A2:B4,2,FALSE)']]),n=sort(s);
 assert.equal(text(n,s.rows[5]!), '=SUM(B2:B4)'); assert.equal(text(n,s.rows[5]!,2),'=VLOOKUP(2,A2:B4,2,FALSE)');
 const v=evaluateSheet(n).values; assert.equal(v[cellKey(s.rows[5]!,s.cols[1]!)]?.v,60);assert.equal(v[cellKey(s.rows[5]!,s.cols[2]!)]?.v,20);
});
for(const direction of ['asc','desc'] as const)test('blank key remains inside block and repeat sort is stable '+direction,()=>{
 const s=sheet([['h'],[2,'x'],[undefined,'empty key'],[1,'y'],[],['Total',99]]),n=sort(s,direction);
 assert.deepEqual(n.rows,(direction==='asc'?[0,3,1,2,4,5]:[0,1,3,2,4,5]).map(i=>s.rows[i]));
 assert.deepEqual(sort(n,direction),n);
});
test('leading blanks, ties, single row, no blank total',()=>{
 const s=sheet([['h'],[],[2,'first'],[2,'second'],[1,'third'],[],[0,'tail']]);
 assert.deepEqual(sort(s).rows,[0,1,4,2,3,5,6].map(i=>s.rows[i]));
 const one=sheet([['h'],[1],[],[0]]);assert.deepEqual(sort(one),one);
 const all=sheet([['h'],[2],[1],['Total']]);assert.deepEqual(sort(all,'desc').rows,[0,3,1,2].map(i=>all.rows[i]));
});
test('mixed types and case-insensitive ties in both directions',()=>{
 const s=sheet([['h'],[true],[false],['=1/0'],['z'],['A'],[3],[-1],['a'],[undefined,'empty']]);
 assert.deepEqual(sort(s).rows,[0,7,6,5,8,4,2,1,3,9].map(i=>s.rows[i]));
 assert.deepEqual(sort(s,'desc').rows,[0,3,1,2,4,5,8,6,7,9].map(i=>s.rows[i]));
});
test('cross-row refs between moving rows and off-sheet refs',()=>{
 const s=sheet([['h'],[3,'=A3'],[1,'=A4'],[2,'=A3']]),n=sort(s);
 assert.equal(text(n,s.rows[1]!), '=#REF!');assert.equal(text(n,s.rows[2]!), '=A3');assert.equal(text(n,s.rows[3]!), '=A2');
});
test('range ends shift together; off-sheet invalidates whole range',()=>{
 const s=sheet([['h'],[3,'=SUM(A1:A2)'],[1,'=SUM(A1:A3)'],[2,'=SUM(A3:$A$4)']]),n=sort(s);
 assert.equal(text(n,s.rows[1]!), '=SUM(A3:A4)');assert.equal(text(n,s.rows[2]!), '=SUM(#REF!)');assert.equal(text(n,s.rows[3]!), '=SUM(A2:$A$4)');
});
test('deleted-row canonical reference remains unchanged',()=>{
 const s=sheet([['h'],[2],[1]]),k=cellKey(s.rows[1]!,s.cols[1]!);s.cells[k]='=#{r999999:c000001}';assert.equal(sort(s).cells[k],s.cells[k]);
});
test('copy and deletion independent semantics',()=>{
 assert.equal(shiftFormulaRefs('=A2+$B3+C$4+$D$5',2,1,20,20),'=B4+$B5+D$4+$D$5');
 const s=sheet([['h'],[1],[2],[3],['sum','=SUM(A2:A4)']]);
 const u=rewriteDeletedRangeEndpoints(s.cells,s.rows,new Set([s.rows[1]!]),s.cols,new Set());
 assert.equal(text({...s,rows:s.rows.filter((_,i)=>i!==1),cells:{...s.cells,...u}},s.rows[4]!), '=SUM(A2:A3)');
});
