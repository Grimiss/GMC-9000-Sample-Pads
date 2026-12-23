import { test } from "node:test";
import assert from "node:assert/strict";
import { Sampler } from "../src/audio/engine.ts";
import { pads } from "../src/state.ts";

test("scheduler plays a complete forward/reverse pair, rests, then advances", () => {
  const snapshot = pads.map(p => ({...p}));
  try {
    const e = new Sampler();
    const makeBuffer=(channels:number,length:number,rate:number)=>{
      const data=Array.from({length:channels},()=>new Float32Array(length));
      return {numberOfChannels:channels,length,sampleRate:rate,duration:length/rate,getChannelData:(ch:number)=>data[ch]};
    };
    const silence=()=>{};
    const param=()=>({value:0,setValueAtTime:silence,linearRampToValueAtTime:silence,cancelScheduledValues:silence,setValueCurveAtTime:silence,setTargetAtTime:silence});
    const context={
      currentTime:0,
      createBuffer:makeBuffer,
      createBufferSource:()=>({buffer:null,playbackRate:param(),loop:false,connect:silence,start:silence,stop:silence,disconnect:silence}),
      createGain:()=>({gain:param(),connect:silence,disconnect:silence}),
      createStereoPanner:()=>({pan:param(),connect:silence,disconnect:silence}),
    };
    e.context=context as unknown as AudioContext;
    e.channels=[{gain:{} as GainNode,pan:{} as StereoPannerNode,meter:{} as AnalyserNode,send:{} as GainNode}];
    const buffer=makeBuffer(1,4,4);
    buffer.getChannelData(0).set([.1,.2,.3,.4]);
    pads.forEach(p=>p.armed=false);
    Object.assign(pads[0],{buffer, mode:"CYCLE", pingPong:true, reverse:false, armed:true, start:0,end:1,speed:1,fidelity:100, crossfade:.1, fadeIn:0,fadeOut:0});
    e.sequenceStep=(_id,n)=>[true,false,true,false][n%4];
    e.status="playing";
    e.beginCycle(0,0);
    e.schedule();
    const first=e.voices[0];
    assert.equal(first.owner,"step16");
    assert.equal(first.end-first.start,2);
    assert.deepEqual([...first.source.buffer!.getChannelData(0)],[...buffer.getChannelData(0),...Array.from(buffer.getChannelData(0)).reverse()]);
    context.currentTime=.5;
    assert.equal(e.playbackPosition(0),.5);
    context.currentTime=1;
    assert.equal(e.playbackPosition(0),1);
    context.currentTime=1.5;
    assert.equal(e.playbackPosition(0),.5);
    context.currentTime=2;
    e.schedule();
    assert.equal(e.phase(0)?.audible,false);
    assert.equal(e.voices.length,1,"silent step must not schedule a voice");
    context.currentTime=4;
    e.schedule();
    assert.equal(e.voices.length,2);
    assert.equal(e.voices[1].start,4);
    assert.equal(e.voices[1].end,6);
    assert.equal(e.phase(0)?.interval,2);
    assert.equal(e.phase(0)?.audible,true);
  } finally { snapshot.forEach((p,i)=>Object.assign(pads[i],p)); }
});
