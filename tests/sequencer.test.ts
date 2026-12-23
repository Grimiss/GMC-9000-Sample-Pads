import { test } from "node:test";
import assert from "node:assert/strict";
import { phaseAt, regionDuration, randomCounts, defaultSequenceSteps, sequenceIntervalDuration, pingPongPosition, copyPingPong, normalizeSequenceLength, sequenceLengthOf } from "../src/state.ts";
test("five second sample: three plays then three rests", () => {
  for (const t of [0, 4.99, 5, 14.99, 30])
    assert.equal(phaseAt(t, 5, 3, 3).audible, true);
  for (const t of [15, 20, 29.99])
    assert.equal(phaseAt(t, 5, 3, 3).audible, false);
});
test("independent duration, trim, speed and zero rest", () => {
  assert.equal(regionDuration({ start: 0.25, end: 0.75, speed: 2 }, 8), 2);
  assert.equal(phaseAt(7, 2, 2, 2).audible, false);
  assert.equal(phaseAt(7, 5, 2, 2).audible, true);
  assert.equal(phaseAt(999, 1, 1, 0).audible, true);
});
test("random ranges include exact lower and upper limits", () => {
  assert.deepEqual(
    randomCounts(() => 0),
    { play: 1, rest: 0 },
  );
  assert.deepEqual(
    randomCounts(() => 0.999999),
    { play: 20, rest: 20 },
  );
  for (let i = 0; i < 1000; i++) {
    const r = randomCounts();
    assert.ok(r.play >= 1 && r.play <= 20 && r.rest >= 0 && r.rest <= 20);
  }
});

test("each fresh pad has sixty-four independent enabled steps", () => {
  const a=defaultSequenceSteps(), b=defaultSequenceSteps();
  assert.equal(a.length,64);
  assert.ok(a.every(Boolean));
  a[1]=false;
  assert.equal(b[1],true);
});
test("ping pong consumes two passes per enabled or silent step and advances after the return", () => {
  assert.equal(sequenceIntervalDuration(2,true),4);
  assert.equal(sequenceIntervalDuration(2,false),2);
  assert.deepEqual([0,.25,.5,.75,1].map(pingPongPosition),[0,.5,1,.5,0]);
  const source=Float32Array.from([9,1,2,3,8]), out=new Float32Array(6);
  copyPingPong(source,out,1,3);
  assert.deepEqual(Array.from(out),[1,2,3,3,2,1]);
});

test("independent sequence lengths accept any integer from 1 through 64",()=>{
 for(const n of [1,3,8,32,64])assert.equal(sequenceLengthOf({mode:"CYCLE",loop:true,sequenceLength:n}),n);
 assert.equal(normalizeSequenceLength(90),64);assert.equal(normalizeSequenceLength(-3),1);assert.equal(normalizeSequenceLength(NaN,8),8);
 assert.equal(sequenceLengthOf({mode:"CYCLE",loop:true}),64);
});
