import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITY_EVENTS, createActivityFilter, createLiveReader, pageIsBeingRead } from './chat-read-while-open';
function fixture() {
  let time = 100000, current: string | null = 'room', visible = true, focused = true, serial = 0;
  const pending = new Map<number, { due: number; fn: () => void }>();
  const marks: Array<[string,string]> = [];
  const reader = createLiveReader((key,through) => marks.push([key,through]),
    () => ({ visibilityState: visible ? 'visible' : 'hidden', hasFocus: () => focused }), () => current,
    { now: () => time, timers: {
      setTimeout(fn,ms) { const id = ++serial; pending.set(id,{ due: time+ms,fn }); return id; },
      clearTimeout(id) { pending.delete(id as number); },
    } });
  return { reader,marks,pending, open(key: string | null) { current=key; },
    visibility(value: boolean) { visible=value; }, focus(value: boolean) { focused=value; },
    advance(ms: number) {
      const target=time+ms;
      while (true) {
        const next=[...pending].filter(([,j]) => j.due<=target).sort((a,b) => a[1].due-b[1].due)[0];
        if (!next) break;
        time=next[1].due; pending.delete(next[0]); next[1].fn();
      }
      time=target;
    },
  };
}
test('activity eligibility: exactly 60 s counts; older, hidden or unfocused does not', () => {
  const page={ visibilityState:'visible',hasFocus:()=>true };
  assert.equal(pageIsBeingRead(page,1,60001),true);
  assert.equal(pageIsBeingRead(page,1,60002),false);
  assert.equal(pageIsBeingRead({ ...page,visibilityState:'hidden' },1,2),false);
  assert.equal(pageIsBeingRead({ ...page,hasFocus:()=>false },1,2),false);
});
test('only trusted interactions count; repeated screen coordinates and scroll do not renew activity', () => {
  assert.deepEqual([...ACTIVITY_EVENTS].sort(),['keydown','pointerdown','pointermove','touchmove','touchstart','wheel'].sort());
  const filter=createActivityFilter();
  for (const type of ACTIVITY_EVENTS) assert.equal(filter({type,isTrusted:false,screenX:500,screenY:500}),false);
  const move=(x:number,y:number,isTrusted=true)=>filter({type:'pointermove',screenX:x,screenY:y,isTrusted});
  assert.equal(move(10,20),false); assert.equal(move(10,20),false);
  assert.equal(move(11,20,false),false); assert.equal(move(10,20),false); assert.equal(move(10,21),true);
  for (const type of ACTIVITY_EVENTS.filter(t=>t!=='pointermove')) assert.equal(filter({type,isTrusted:true}),true);
});
test('a burst marks immediately and trails with exactly the newest shown message', () => {
  const f=fixture(); f.reader.arrived('room','one'); f.advance(100);
  f.reader.arrived('room','two'); f.reader.arrived('room','three');
  assert.deepEqual(f.marks,[['room','one']]); f.advance(900);
  assert.deepEqual(f.marks,[['room','one'],['room','three']]);
  f.advance(5000); assert.equal(f.marks.length,2); f.reader.dispose();
});
test('idle laptop reads nothing until the first interaction, using the newest missed message', () => {
  const f=fixture(); f.advance(60001); f.reader.arrived('room','away-one'); f.reader.arrived('room','away-two');
  f.reader.returned(); f.advance(4000); assert.deepEqual(f.marks,[]);
  f.reader.interacted(); assert.deepEqual(f.marks,[['room','away-two']]); f.reader.dispose();
});
test('hidden or unfocused arrivals wait for visibility and focus without inventing activity', () => {
  const f=fixture(); f.visibility(false); f.reader.arrived('room','hidden'); f.reader.interacted();
  assert.equal(f.marks.length,0); f.visibility(true); f.focus(false); f.reader.returned();
  assert.equal(f.marks.length,0); f.focus(true); f.reader.returned();
  assert.deepEqual(f.marks,[['room','hidden']]); f.reader.dispose();
});
test('a trailing burst never marks a room that was closed or replaced', () => {
  const f=fixture(); f.reader.arrived('room','first'); f.reader.arrived('room','last');
  f.open('different'); f.advance(1000); f.reader.interacted(); assert.deepEqual(f.marks,[['room','first']]);
  f.open(null); f.reader.returned(); assert.equal(f.marks.length,1);
  f.open('room'); f.reader.interacted(); assert.deepEqual(f.marks,[['room','first'],['room','last']]); f.reader.dispose();
});
test('a burst that crosses the idle deadline does not mark at its trailing edge', () => {
  const f=fixture(); f.advance(59500); f.reader.arrived('room','first'); f.reader.arrived('room','last');
  f.advance(1000); assert.deepEqual(f.marks,[['room','first']]); f.reader.returned(); assert.equal(f.marks.length,1);
  f.reader.interacted(); assert.deepEqual(f.marks,[['room','first'],['room','last']]); f.reader.dispose();
});
test('dispose cancels pending marks', () => {
  const f=fixture(); f.reader.arrived('room','one'); f.reader.arrived('room','two'); f.reader.dispose();
  assert.equal(f.pending.size,0); f.advance(5000); assert.deepEqual(f.marks,[['room','one']]);
});
