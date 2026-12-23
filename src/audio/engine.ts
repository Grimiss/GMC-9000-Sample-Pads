import { preparedRegion } from "./region.ts";
import { modeOf, cycleAllowed, studio, type FXState } from "../v2/model.ts";
import { createEffects } from "./effects.ts";
import { pads, regionDuration, phaseAt, sequenceIntervalDuration, pingPongPosition, copyPingPong, sequenceLengthOf, sequenceRepeats } from "../state.ts";
interface Voice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  start: number;
  end: number;
  pad: number;
  owner: string;
  velocity: number;
  occurrence?: string;
  pingPong: boolean;
  panner: StereoPannerNode;
}
/** AudioContext time is the sole transport clock. The timer only fills a look-ahead queue. */
export class Sampler {
  channels: {gain: GainNode; pan: StereoPannerNode; meter: AnalyserNode; send: GainNode; dry?:GainNode}[] = [];
  muted = new Set<number>();
  soloed = new Set<number>();
  sends = Array(9).fill(0) as number[];
  /** Set by the shared-context Studio adapter before building the pad mixer. */
  pedalSendDestination: AudioNode | null = null;
  pedalSendMaster: GainNode | null = null;
  context!: AudioContext;
  master!: GainNode;
  crusher!: AudioWorkletNode;
  delay!: DelayNode;
  delayWet!: GainNode;
  reverbWet!: GainNode;
  status: "stopped" | "playing" | "paused" = "stopped";
  epoch = 0;
  elapsed = 0;
  voices: Voice[] = [];
  origins = new Map<number, number>();
  next = new Map<number, number>();
  timer = 0;
  seqEnabled = true;
  stepMode = false;
  clockSource: "internal"|"dm" = "internal";
  hostTransport: "stopped"|"playing"|"paused" = "stopped";
  // DM integration: call receiveHostTransport on transport edges only, not BPM ticks
  // or tape splice events. Host must unlock audio from a user gesture first.
  // Standalone context suspension is not suitable for a shared DM AudioContext.
  async receiveHostTransport(command:"play"|"pause"|"stop"){
    this.hostTransport=command==="play"?"playing":command==="pause"?"paused":"stopped";
    if(this.clockSource!=="dm")return;
    if(command==="play"){await this.init();if(this.status==="paused"){await this.play();return;}if(this.status==="playing")await this.stop();await this.play(false);}
    else if(command==="pause")await this.pause();
    else await this.stop();
  }
  async setClockSource(source:"internal"|"dm"){
    if(source===this.clockSource)return;
    await this.stop();this.clockSource=source;
    if(source==="dm"&&this.hostTransport==="playing")await this.play(false);
  }
  async stopAndDisarm(){await this.stop();for(const p of pads)p.armed=false;}

  overlapClock = new Map<number,{time:number,index:number,previous:boolean,decisions:Map<number,"rest"|"skip"|"play">,endIndex?:number}>();
  sequenceMarks = new Map<number,{time:number,index:number,duration:number,audible:boolean,skipped?:boolean}[]>();
  /** Edits affect the next unscheduled step without resetting the running sample. */
  invalidateSequenceSteps(id:number) { this.overlapClock.get(id)?.decisions.clear(); }
  setSequenceRepeat(id:number,repeat:boolean) {
    pads[id].sequenceRepeat=repeat;
    const clock=this.overlapClock.get(id);
    if(clock){clock.endIndex=undefined;clock.decisions.clear();}
  }
  sequenceStep: ((id:number,index:number)=>boolean)|null=null;
  sequenceReset: ((id:number)=>void)|null=null;
  private pingCache = new WeakMap<AudioBuffer, {key:string,buffer:AudioBuffer}>();
  stepDuration(id: number) { const p=pads[id]; if(!p.buffer)return 0; const b=p.buffer; const processed=!!(p.pitch || (p.stretch??1)!==1 || p.fadeIn || p.fadeOut || p.crossfade); const length=processed?Math.max(1,Math.round(Math.max(1,Math.floor((p.end-p.start)*b.length))*(p.stretch??1)))/b.sampleRate:(p.end-p.start)*b.duration; return Math.max(.001,length/(p.speed*2**(studio.fx.pitch/12))); }

  output!: GainNode;
  limiter!: DynamicsCompressorNode;
  filter!: BiquadFilterNode;
  characterFilter!: BiquadFilterNode;
  drive!: WaveShaperNode;
  saturationWet!: GainNode;
  saturationDry!: GainNode;
  feedback!: GainNode;
  convolver!: ConvolverNode;
  songEnd = Infinity;
  random = Math.random;
  private decisions = new Map<string, boolean>();
  cancelPlan: { when: number; fade: number } | null = null;
  sceneFade = new Map<number, { at: number; seconds: number }>();
  private initializing: Promise<void> | null = null;
  async init() {
    if (this.initializing) await this.initializing;
    if (!this.context) {
      this.initializing = this.createGraph();
      try {
        await this.initializing;
      } catch (e) {
        await (this.context as AudioContext | undefined)?.close();
        this.context = undefined as unknown as AudioContext;
        throw e;
      } finally {
        this.initializing = null;
      }
    }
    if (this.context.state === "suspended" && this.status !== "paused")
      await this.context.resume();
  }
  private async createGraph() {
    this.context = new AudioContext();
    await this.context.audioWorklet.addModule(
      `${import.meta.env.BASE_URL}crusher.js`,
    );
    const c = this.context;
    this.master = c.createGain();
    this.master.gain.value = 0.7;
    this.crusher = new AudioWorkletNode(c, "gmc-crusher");
    this.characterFilter = c.createBiquadFilter();
    this.characterFilter.type = "lowpass";
    this.characterFilter.frequency.value = 22000;
    this.drive = c.createWaveShaper();
    const curve = new Float32Array(2048);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / (curve.length - 1)) * 2 - 1;
      curve[i] = Math.tanh(x * 8) / Math.tanh(8);
    }
    this.drive.curve = curve;
    this.saturationWet = c.createGain();
    this.saturationDry = c.createGain();
    this.saturationWet.gain.value = 0;
    this.saturationDry.gain.value = 1;
    this.filter = c.createBiquadFilter();
    this.filter.type = "lowpass";
    this.filter.frequency.value = 22000;
    this.crusher.connect(this.characterFilter);
    this.characterFilter.connect(this.drive);
    this.drive.connect(this.saturationWet);
    this.saturationWet.connect(this.filter);
    this.characterFilter.connect(this.saturationDry);
    this.saturationDry.connect(this.filter);
    this.filter.connect(this.master);
    this.limiter = c.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 6;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.15;
    this.output = c.createGain();
    this.master.connect(this.limiter);
    this.limiter.connect(this.output);
    this.output.connect(c.destination);
    Object.assign(this, createEffects(c, this.filter, this.master));
    if(this.pedalSendDestination){this.pedalSendMaster=c.createGain();this.pedalSendMaster.gain.value=this.master.gain.value;this.pedalSendMaster.connect(this.pedalSendDestination);}
    this.channels = pads.map(p => {
      const gain=c.createGain(),pan=c.createStereoPanner(),meter=c.createAnalyser(),send=c.createGain(),dry=c.createGain();
      const amount=this.sends[p.id]??0;
      gain.gain.value=p.level;pan.pan.value=p.pan??0;meter.fftSize=256;
      send.gain.value=amount;dry.gain.value=this.pedalSendDestination?1-amount:1;
      gain.connect(pan);pan.connect(meter);meter.connect(dry);dry.connect(this.crusher);meter.connect(send);
      if(this.pedalSendMaster)send.connect(this.pedalSendMaster);
      else{send.connect(this.delay);send.connect(this.convolver);}
      return {gain,pan,meter,send,dry};
    });
    this.setFX(studio.fx);
    this.degrade(c.sampleRate, 24);
    this.timer = window.setInterval(() => this.schedule(), 25);
  }
  async import(file: File, id: number) {
    await this.init();
    const buffer = await this.context.decodeAudioData(await file.arrayBuffer());
    this.cancel(id);
    Object.assign(pads[id], {
      buffer,
      name: file.name.replace(/\.wav$/i, ""),
      start: 0,
      end: 1,
    });
    if (this.status !== "stopped" && pads[id].armed) this.resetPad(id);
  }
  async trigger(id: number, independent = false, velocity = 1) {
    await this.init();
    const p = pads[id];
    if(this.clockSource==="dm"&&this.hostTransport!=="playing"&&!independent&&modeOf(p)!=="ONE SHOT"){if(p.buffer)p.armed=!p.armed;return;}
    if (this.status === "paused" && this.clockSource==="internal") await this.play();
    if (!p.buffer) return;
    if (this.stepMode || independent || modeOf(p) === "ONE SHOT") {
      if (p.retrigger === "replace")
        this.cancelPadOwner(id, independent ? "manual" : "manual");
      if (this.status === "stopped") {
        this.status = "playing";
        this.epoch = this.context.currentTime;
      }
      this.voice(id, this.context.currentTime + 0.005, 0, "manual", velocity);
      return;
    }
    p.armed = this.status === "stopped" ? true : !p.armed;
    if (p.armed) {
      if (this.status === "stopped") {
        this.status = "playing";
        this.epoch = this.context.currentTime;
        this.elapsed = 0;
      }
      this.resetPad(id);
    } else {
      this.cancelPadOwner(id, "seq");
    this.cancelPadOwner(id, "step16");
      this.origins.delete(id);
      this.next.delete(id);
    }
    this.schedule();
  }
  async play(autoArm=true) {
    await this.init();
    if (this.status === "paused") {
      await this.context.resume();
      this.status = "playing";
      return;
    }
    if (this.status === "playing") return;
    this.status = "playing";
    this.epoch = this.context.currentTime;
    this.elapsed = 0;
    const loaded = pads.filter((p) => p.buffer && modeOf(p) !== "ONE SHOT");
    if (autoArm && !loaded.some((p) => p.armed)) loaded.forEach((p) => (p.armed = true));
    for (const p of loaded.filter((p) => p.armed)) this.resetPad(p.id);
    this.schedule();
  }
  async pause() {
    if (this.status !== "playing") return;
    await this.context.suspend();
    this.status = "paused";
  }
  async stop() {
    if (!this.context) return;
    this.voices.forEach((v) => {
      try {
        v.gain.gain.cancelScheduledValues(this.context.currentTime);
        v.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.001);
        v.source.stop(this.context.currentTime + 0.005);
      } catch {}
    });
    this.voices = [];
    this.next.clear();
    this.origins.clear();this.overlapClock.clear();this.sequenceMarks.clear();
    this.elapsed = 0;
    this.status = "stopped";
    this.songEnd = Infinity;
    if (this.context.state === "suspended") await this.context.resume();
  }
  resetPad(id: number) {
    this.cancelPadOwner(id, "seq");
    this.cancelPadOwner(id, "step16");
    this.beginCycle(id, this.context.currentTime + 0.01);
  }
  beginCycle(id: number, when: number) {
    this.origins.set(id, when);
    this.next.set(id, 0);
    this.sequenceReset?.(id);
    this.overlapClock.delete(id);this.sequenceMarks.delete(id);
    for (const key of this.decisions.keys())
      if (key.startsWith(`${id}/`)) this.decisions.delete(key);
  }
  changed(id: number) {
    if (this.status !== "stopped" && pads[id].armed) this.resetPad(id);
  }
  private cancelPadOwner(id: number, owner: string) {
    for (const v of this.voices.filter(
      (v) => v.pad === id && v.owner === owner,
    )) {
      try {
        v.gain.gain.cancelScheduledValues(this.context.currentTime);
        v.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.001);
        v.source.stop(this.context.currentTime + 0.005);
      } catch {}
      this.voices = this.voices.filter((x) => x !== v);
    }
  }
  cancel(id: number) {
    for (const v of this.voices.filter((v) => v.pad === id)) {
      try {
        v.gain.gain.cancelScheduledValues(this.context.currentTime);
        v.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.001);
        v.source.stop(this.context.currentTime + 0.005);
      } catch {}
    }
    this.voices = this.voices.filter((v) => v.pad !== id);
  }
  // Per-voice character is upstream of the pad mixer and sends. No timing changes.
  private characterCache=new WeakMap<AudioBuffer,Map<string,AudioBuffer>>();
  private colour(buffer:AudioBuffer,id:number){
    const p=pads[id],medium=p.character??"DIGITAL",era=p.characterEra??"00s",f=Math.max(0,Math.min(1,(p.fidelity??50)/100));
    const age=era==="80s"?1:era==="90s"?.55:.12;
    const amount=(1-f)*age;
    if(amount===0)return buffer;
    const key=medium+era+f;let versions=this.characterCache.get(buffer);if(!versions){versions=new Map();this.characterCache.set(buffer,versions);}const hit=versions.get(key);if(hit)return hit;
    const out=this.context.createBuffer(buffer.numberOfChannels,buffer.length,buffer.sampleRate),sr=buffer.sampleRate;
    for(let ch=0;ch<buffer.numberOfChannels;ch++){
      const input=buffer.getChannelData(ch),data=out.getChannelData(ch);let low=0,held=0,phase=1,crackle=0;
      const bits=Math.max(5,Math.round(24-19*amount)),quant=2**(bits-1),ratio=Math.max(.08,1-1.6*amount);
      for(let i=0;i<input.length;i++){
        const dry=input[i];let wet=dry;
        if(medium==="DIGITAL"){phase+=ratio;if(phase>=1){phase-=1;held=Math.round(dry*quant)/quant;}wet=held;}
        else if(medium==="TAPE"){const pos=Math.max(0,Math.min(input.length-1,i+amount*sr*.0015*(Math.sin(i/sr*2*Math.PI*.65)+.2*Math.sin(i/sr*2*Math.PI*7))));const j=Math.floor(pos);const v=input[j]*(1-(pos-j))+(input[Math.min(j+1,input.length-1)]??0)*(pos-j);const drive=1+amount*4;wet=Math.tanh(v*drive)/Math.tanh(drive)+(Math.random()*2-1)*amount*.012;}
        else {if(Math.random()<amount*.0008)crackle=(Math.random()*2-1)*.25;crackle*=.84;wet=dry+crackle+(Math.random()*2-1)*amount*.018;}
        if(medium!=="DIGITAL"){low+=(wet-low)*Math.max(.05,1-amount*.9);wet=low;}
        data[i]=dry+(wet-dry)*Math.min(1,amount*2);
      }
    }
    if(versions.size>=3)versions.delete(versions.keys().next().value!);versions.set(key,out);return out;
  }
  private voice(
    id: number,
    when: number,
    offset: number,
    owner = "manual",
    velocity = 1,
    occurrence?: string,
    continuous = false,
    envelope?: {attack:number;release:number;crossIn:boolean;crossOut:boolean},
  ) {
    const p = pads[id];
    if (
      !p.buffer ||
      ((owner === "seq" || owner === "midi" || owner === "scene") &&
        when >= this.songEnd - 1e-7)
    )
      return;
    const c = this.context;
    if (this.voices.length >= 128) {
      const oldest = this.voices[0];
      oldest.gain.gain.setTargetAtTime(0, c.currentTime, 0.001);
      try {
        oldest.source.stop(c.currentTime + 0.005);
      } catch {}
      this.voices.shift();
    }
    const source = c.createBufferSource();
    let prepared = preparedRegion({
      ...p,
      reverse: p.reverse !== studio.fx.reverse,
      crossfade:0, ...(envelope?{fadeIn:0,fadeOut:0}:{}),
    });
    const pingPong=!!p.pingPong&&!this.stepMode;
    if(pingPong){
      const base=prepared ?? p.buffer;
      const a=prepared?0:Math.floor(p.start*base.length);
      const n=prepared?base.length:Math.max(1,Math.floor(p.end*base.length)-a);
      const key=a+":"+n; const cached=this.pingCache.get(base); const out=cached?.key===key?cached.buffer:c.createBuffer(base.numberOfChannels,n*2,base.sampleRate);
      if(cached?.key!==key){
      for(let ch=0;ch<base.numberOfChannels;ch++){
        const d=base.getChannelData(ch),o=out.getChannelData(ch);
        copyPingPong(d,o,a,n);
      }
      this.pingCache.set(base,{key,buffer:out});}
      prepared=out;
    }
    source.buffer = this.colour(prepared ?? (p.reverse !== studio.fx.reverse ? this.reversed(p.buffer) : p.buffer), id);
    source.playbackRate.value = p.speed * 2 ** (studio.fx.pitch / 12);
    const gain = c.createGain();
    gain.gain.value = velocity;
    const panner = c.createStereoPanner();
    panner.pan.value = p.pan ?? 0;
    source.connect(gain);
    gain.connect(panner);
    panner.pan.value = 0;
    panner.connect(this.channels[id].gain);
    const duration = prepared
      ? prepared.duration
      : (p.end - p.start) * p.buffer.duration;
    const start = prepared
      ? 0
      : (p.reverse !== studio.fx.reverse ? 1 - p.end : p.start) *
        p.buffer.duration;
    const actualRate = source.playbackRate.value,
      total = Math.max(0.001, duration / actualRate - offset),
      edge = Math.min(0.002, total / 4);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(velocity, when + edge);
    if (!continuous) {
      gain.gain.setValueAtTime(
        velocity,
        when + Math.max(edge, total - edge),
      );
      gain.gain.linearRampToValueAtTime(0, when + total);
    }
    if(envelope){
      const a=Math.min(total/2,Math.max(0,envelope.attack)),b=Math.min(total/2,Math.max(0,envelope.release));
      gain.gain.cancelScheduledValues(when);
      gain.gain.setValueAtTime(a?0:velocity,when);
      if(a){if(envelope.crossIn){const curve=Float32Array.from({length:64},(_,i)=>velocity*Math.sin(i/63*Math.PI/2));gain.gain.setValueCurveAtTime(curve,when,a);}else gain.gain.linearRampToValueAtTime(velocity,when+a);}
      if(b){gain.gain.setValueAtTime(velocity,when+total-b);if(envelope.crossOut){const curve=Float32Array.from({length:64},(_,i)=>velocity*Math.cos(i/63*Math.PI/2));gain.gain.setValueCurveAtTime(curve,when+total-b,b);}else gain.gain.linearRampToValueAtTime(0,when+total);}
    }
    if (continuous) {
      source.loop = true;
      source.loopStart = start;
      source.loopEnd = start + duration;
      source.start(when, start + offset * actualRate);
    } else
      source.start(
        when,
        start + offset * actualRate,
        Math.max(0.001, duration - offset * actualRate),
      );
    const sf = owner === "seq" ? this.sceneFade.get(id) : undefined;
    if (sf && sf.seconds > 0 && when < sf.at + sf.seconds) {
      const peak = velocity;
      gain.gain.cancelScheduledValues(when);
      gain.gain.setValueAtTime(
        peak * Math.max(0, (when - sf.at) / sf.seconds),
        when,
      );
      if (continuous)
        gain.gain.linearRampToValueAtTime(
          peak,
          Math.max(when + 0.002, sf.at + sf.seconds),
        );
      else {
        gain.gain.linearRampToValueAtTime(
          peak * Math.min(1, (when + total - sf.at) / sf.seconds),
          when + Math.max(0.001, total - edge),
        );
        gain.gain.linearRampToValueAtTime(0, when + total);
      }
    }
    const v = {
      source,
      gain,
      start: when,
      end: continuous ? Infinity : when + duration / actualRate - offset,
      pad: id,
      owner,
      panner,
      velocity,
      occurrence,
      pingPong,
    };
    this.voices.push(v);
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      panner.disconnect();
      this.voices = this.voices.filter((x) => x !== v);
    };
  }
  scheduledTrigger(
    id: number,
    when: number,
    velocity: number,
    owner: string,
    occurrence?: string,
  ) {
    if (!this.context || !pads[id]?.buffer) return;
    if (pads[id].retrigger === "replace")
      for (const v of this.voices.filter(
        (v) => v.pad === id && v.owner === owner && v.start < when,
      )) {
        const planned = v as typeof v & { stopAt?: number };
        if (planned.stopAt === undefined || when < planned.stopAt) {
          planned.stopAt = when;
          v.gain.gain.cancelScheduledValues(when);
          v.gain.gain.setTargetAtTime(0, when, 0.001);
          try {
            v.source.stop(when + 0.005);
          } catch {}
        }
      }
    this.voice(
      id,
      Math.max(this.context.currentTime, when),
      0,
      owner,
      Math.max(0, Math.min(1, velocity)),
      occurrence,
    );
  }
  cancelOwner(owner: string, after = -Infinity) {
    if (this.cancelPlan) {
      const { when, fade } = this.cancelPlan;
      this.stopOwnerAt(owner, when, fade);
      this.voices = this.voices.filter((v) => v.owner !== owner);
      return;
    }

    for (const v of this.voices.filter(
      (v) => v.owner === owner && v.start >= after,
    )) {
      try {
        v.gain.gain.cancelScheduledValues(this.context.currentTime);
        v.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.001);
        v.source.stop(this.context.currentTime + 0.005);
      } catch {}
      this.voices = this.voices.filter((x) => x !== v);
    }
  }
  enableSequencer(on: boolean) {
    this.seqEnabled = on;
    if (!on) this.cancelOwner("seq");
  }
  reversedCache = new WeakMap<AudioBuffer, AudioBuffer>();
  private reversed(buffer: AudioBuffer) {
    let r = this.reversedCache.get(buffer);
    if (!r) {
      r = this.context.createBuffer(
        buffer.numberOfChannels,
        buffer.length,
        buffer.sampleRate,
      );
      for (let ch = 0; ch < buffer.numberOfChannels; ch++)
        r.getChannelData(ch).set(buffer.getChannelData(ch).slice().reverse());
      this.reversedCache.set(buffer, r);
    }
    return r;
  }
  schedule() {
    if (this.status !== "playing" || this.stepMode || (this.clockSource==="dm"&&this.hostTransport!=="playing")) return;
    const now = this.context.currentTime;
    for (const p of pads) {
      if (!this.seqEnabled || !p.buffer || !p.armed || modeOf(p) === "ONE SHOT")
        continue;
      const origin = this.origins.get(p.id);
      if (origin === undefined) continue;
      const d = sequenceIntervalDuration(this.stepDuration(p.id),!!p.pingPong);
      if((modeOf(p)==="CYCLE"&&this.sequenceStep)||(modeOf(p)==="LOOP"&&!p.pingPong)){
        const sequence=modeOf(p)==="CYCLE",rate=p.speed*2**(studio.fx.pitch/12),x=p.pingPong?0:Math.min(d/4,Math.max(0,p.crossfade??.01)/rate);
        let clock=this.overlapClock.get(p.id);if(!clock){clock={time:origin,index:0,previous:false,decisions:new Map()};this.overlapClock.set(p.id,clock);}
        const length=sequenceLengthOf(p);
        if(sequence&&!sequenceRepeats(p))clock.endIndex??=Math.max(length,Math.ceil(clock.index/length)*length);
        else clock.endIndex=undefined;
        const limit=clock.endIndex??Infinity;
        // A crossfade may need the upcoming trigger early. Reuse that same roll at onset.
        const decisions=clock.decisions;
        const decide=(n:number)=>{
          if(n>=limit)return "rest";
          if(!sequence)return "play";
          const cached=decisions.get(n);
          if(cached)return cached;
          const chance=p.skipChance??0;
          const result=!this.sequenceStep!(p.id,n)?"rest":
            chance>0 && this.random()<chance/4?"skip":"play";
          decisions.set(n,result);
          return result;
        };
        let guard=0;while(clock.index<limit&&clock.time<now+.12&&guard++<128){
          const n=clock.index,result=decide(n),on=result==="play",t=clock.time;
          const following=x>0 && result!=="rest"?decide(n+1):"rest";
          // Preserve the programmed overlap timing even on silent occurrences.
          const span=d-(following!=="rest"?x:0),next=on && following==="play";
          const marks=this.sequenceMarks.get(p.id)??[];marks.push({time:t,index:n,duration:span,audible:on,skipped:result==="skip"});while(marks.length>2&&marks[1].time<=now)marks.shift();this.sequenceMarks.set(p.id,marks);
          if(on&&t>=now-.025)this.voice(p.id,Math.max(t,now),0,sequence?"step16":"seq",1,undefined,false,{attack:clock.previous&&x>0?x:(p.fadeIn??0)/rate,release:next?x:(p.fadeOut??0)/rate,crossIn:clock.previous&&x>0,crossOut:next&&x>0});
          clock.previous=on;clock.index++;clock.time+=span;clock.decisions.delete(n);
        }
        // Keep the pad armed through its last full step (including rests).
        // Never stop the shared audio transport or other pads at this boundary.
        if(clock.index>=limit&&now>=clock.time){p.armed=false;this.origins.delete(p.id);this.next.delete(p.id);this.overlapClock.delete(p.id);this.sequenceMarks.delete(p.id);}
        continue;
      }
      if (modeOf(p) === "LOOP") {
        if (
          !this.voices.some(
            (v) => v.pad === p.id && v.owner === "seq" && v.source.loop,
          )
        ) {
          const offset = Math.max(0, now - origin) % d;
          this.voice(
            p.id,
            Math.max(now, origin),
            offset,
            "seq",
            1,
            undefined,
            true,
          );
        }
        continue;
      }

      let n = this.next.get(p.id) ?? 0;
      if (origin + n * d < now - 0.1) n = Math.floor((now - origin) / d);
      let guard = 0;
      while (origin + n * d < now + 0.12 && guard++ < 256) {
        const t = origin + n * d;
        const cycle = Math.floor(n / (p.play + p.rest)),
          key = `${p.id}/${cycle}`;
        if (!this.decisions.has(key))
          this.decisions.set(key, cycleAllowed(p, cycle, this.random));
        if (this.decisions.size > 1024)
          this.decisions.delete(this.decisions.keys().next().value!);
        if (
          modeOf(p) === "LOOP" ||
          (n % (p.play + p.rest) < p.play && this.decisions.get(key))
        ) {
          const late = Math.max(0, now - t);
          if (late < d) this.voice(p.id, Math.max(now, t), late, "seq");
        }
        n++;
      }
      this.next.set(p.id, n);
    }
  }
  playbackPosition(id:number) { if(!this.context)return undefined; const now=this.context.currentTime; const v=this.voices.filter(v=>v.pad===id&&v.start<=now&&v.end>now).slice(-1)[0]; if(!v)return undefined; const rate=v.source.playbackRate.value; const d=(v.source.loop?v.source.loopEnd-v.source.loopStart:(v.end-v.start)*rate)/rate; if(!(d>0))return undefined; const x=((now-v.start)%d)/d; return v.pingPong?pingPongPosition(x):x; }
  phase(id: number) {
    const p = pads[id],
      o = this.origins.get(id);
    if (!p.buffer || o === undefined || this.status === "stopped") return null;
    if(modeOf(p)==="CYCLE"&&this.sequenceStep){
      const now=this.context.currentTime;
      const mark=this.sequenceMarks.get(id)?.filter(m=>m.time<=now).slice(-1)[0];
      if(!mark||!p.armed)return {audible:false,interval:0,position:0,remaining:1};
      const progress=Math.max(0,Math.min(1,(now-mark.time)/mark.duration));
      return {audible:mark.audible&&now<mark.time+mark.duration,interval:mark.index,position:p.pingPong&&mark.audible?pingPongPosition(progress):progress,remaining:1};
    }
    const phase = phaseAt(
      this.context.currentTime - o,
      sequenceIntervalDuration(this.stepDuration(id),!!p.pingPong),
      modeOf(p) === "LOOP" ? 1 : p.play,
      modeOf(p) === "LOOP" ? 0 : p.rest,
    );
    const cycle = Math.floor(phase.interval / (p.play + p.rest));
    if (modeOf(p) === "CYCLE" && this.decisions.get(`${id}/${cycle}`) === false)
      phase.audible = false;
    if(p.pingPong)phase.position=pingPongPosition(phase.position);
    return phase;
  }
  clearTails() {
    if (!this.context) return;
    this.filter.disconnect(this.delay);
    this.filter.disconnect(this.convolver);
    for (const n of [
      this.delay,
      this.feedback,
      this.delayWet,
      this.convolver,
      this.reverbWet,
    ])
      n.disconnect();
    Object.assign(this, createEffects(this.context, this.filter, this.master));
    this.crusher.port.postMessage({ clear: true });
    for (const param of [
      this.filter.frequency,
      this.filter.Q,
      this.characterFilter.frequency,
      this.master.gain,
    ])
      param.cancelScheduledValues(this.context.currentTime);
    this.pedalSendMaster?.gain.cancelScheduledValues(this.context.currentTime);
    this.setFX(studio.fx);
  }
  setFX(fx: FXState, when = this.context?.currentTime ?? 0, ramp = 0.015) {
    if (!this.context) return;
    const at = Math.max(this.context.currentTime, when);
    const param = (p: AudioParam, v: number) => {
      p.setTargetAtTime(v, at, Math.max(0.001, ramp));
    };
    param(
      this.characterFilter.frequency,
      fx.characterBypass ? this.context.sampleRate / 2 : fx.bandwidth,
    );
    param(
      this.filter.frequency,
      fx.filterBypass ? this.context.sampleRate / 2 : fx.filter,
    );
    param(this.filter.Q, fx.resonance);
    const amount = fx.characterBypass ? 0 : fx.saturation * fx.characterAmount;
    param(this.saturationWet.gain, amount);
    param(this.saturationDry.gain, 1 - amount);
    this.crusher.port.postMessage({
      amount: fx.characterBypass ? 0 : fx.characterAmount,
      stutter: fx.stutter,
      stutterSeconds: fx.stutterSeconds,
      when: at,
    });
    param(this.delay.delayTime, fx.delayTime);
    param(this.feedback.gain, fx.delayFeedback);
    for (const v of this.voices)
      param(v.source.playbackRate, pads[v.pad].speed * 2 ** (fx.pitch / 12));
  }
  stopOwnerAt(owner: string, when: number, fade = 0) {
    for (const v of this.voices.filter((v) => v.owner === owner)) {
      v.gain.gain.cancelScheduledValues(when);
      v.gain.gain.setValueAtTime(v.gain.gain.value, when);
      v.gain.gain.linearRampToValueAtTime(0, when + Math.max(0.003, fade));
      try {
        v.source.stop(when + Math.max(0.004, fade));
      } catch {}
    }
  }
  degrade(rate: number, bits: number, when = this.context?.currentTime ?? 0) {
    this.crusher?.port.postMessage({ rate, bits, when });
  }
  volume(v: number, when = this.context?.currentTime ?? 0) {
    this.pedalSendMaster?.gain.setTargetAtTime(v,Math.max(this.context.currentTime,when),.01);
    if (this.master)
      this.master.gain.setTargetAtTime(
        v,
        Math.max(this.context.currentTime, when),
        0.01,
      );
  }
  mix(id: number) { const ch=this.channels[id]; if(!ch)return; const t=this.context.currentTime; ch.gain.gain.setTargetAtTime(this.muted.has(id)||(this.soloed.size>0&&!this.soloed.has(id))?0:pads[id].level,t,.01); ch.pan.pan.setTargetAtTime(pads[id].pan??0,t,.01); const send=Math.max(0,Math.min(1,this.sends[id]??0));ch.send.gain.setTargetAtTime(send,t,.01);ch.dry?.gain.setTargetAtTime(this.pedalSendDestination?1-send:1,t,.01); }
  level(id: number, v: number) {
    pads[id].level = v;
    this.mix(id);
  }
  effects(
    kind: "delay" | "reverb",
    on: boolean,
    amount: number,
    when = this.context?.currentTime ?? 0,
  ) {
    const node = kind === "delay" ? this.delayWet : this.reverbWet;
    if (node)
      node.gain.setTargetAtTime(
        on ? amount : 0,
        Math.max(this.context.currentTime, when),
        0.02,
      );
  }
}
export const engine = new Sampler();
