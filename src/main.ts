import { captureProject } from "./project";
let seqMode=false,seqRunning=false,seqPaused=false;
import { preparedRegion } from "./audio/region";
import { modeOf, studio, padDefaults } from "./v2/model";
import { StudioUI } from "./v2/ui";
import { installViewportFit } from "./viewport";
import { MidiEditor } from "./midi-editor";
let midiEditor: MidiEditor | undefined;
import { loadDemoSamples } from "./audio/demo";
import { audioInput } from "./audio/input";
import { MidiLearn } from "./midi";
import { hardwareMarkup } from "./interface";
import "./style.css";
import {
  pads,
  randomCounts,
  defaultSequenceSteps,
  sequenceLengthOf,
  normalizeSequenceLength,
  sequenceRepeats,
  useSequence,
  pingPongPosition,
  settings,
  type Pad,
  type PadSettings,
} from "./state";
import { engine } from "./audio/engine";
let selected = 0,
  clipboard: PadSettings | null = null;
let history: Pad[][] = [],
  future: Pad[][] = [];
let sr = 12000,
  bits = 10,
  delayOn = false,
  reverbOn = false,
  delayAmount = 0.25,
  reverbAmount = 0.2;
const normalPeak=.99;
const peaks=new WeakMap<AudioBuffer,number>();
const $ = <T extends HTMLElement = HTMLElement>(q: string) =>
  document.querySelector<T>(q)!;
loadDemoSamples();
document.querySelector("#app")!.innerHTML = hardwareMarkup();

$("#stretch").closest("label")!.title = "Non-destructive granular time stretch";
$("#rec").title = "Record connected audio input into selected pad";
function message(s: string) {
  $("#status").textContent = s;
}
function checkpoint() {
  history.push(pads.map((p) => ({ ...p })));
  if (history.length > 40) history.shift();
  future = [];
}
function apply(snapshot: Pad[]) {
  snapshot.forEach((s, i) => {
    if(modeOf(pads[i])!==modeOf(s))engine.cancel(i);
    pads[i] = { ...s };
    engine.changed(i);
  });
  render();
}
function select(id: number) {
  selected = (id + 9) % 9;
  render();
}
function render() {
  if(document.querySelector(".physical-sample-tools button"))refreshPadMode();
  midiEditor?.refresh();
  midiEditor?.changed();
  const p = pads[selected];
  $("#lcd-number").textContent = String(selected + 1).padStart(2, "0");
  $("#lcd-name").textContent = p.name;
  $("#loop").textContent = "SEQUENCE";
  $<HTMLInputElement>("#play-count").value = String(p.play);
  $<HTMLInputElement>("#rest-count").value = String(p.rest);
  for (const key of ["start", "end", "speed", "stretch"] as const) {
    $<HTMLInputElement>("#" + key).value = String(p[key] ?? 1);
    updateKnob(key);
  }
  $<HTMLInputElement>("#pad-level").value = String(p.level);
  document.querySelectorAll<HTMLElement>(".pad").forEach((el) => {
    const id = Number(el.dataset.pad),
      pad = pads[id];
    el.classList.toggle("selected", id === selected);
    el.querySelector(".sample-name")!.textContent = pad.name;
    el.querySelector('[data-count="play"] span')!.textContent = String(
      pad.play,
    ).padStart(2, "0");
    el.querySelector('[data-count="rest"] span')!.textContent = String(
      pad.rest,
    ).padStart(2, "0");
  });
  $("#f1").classList.toggle("active", p.reverse);
  $("#undo").toggleAttribute("disabled", !history.length);
  $("#redo").toggleAttribute("disabled", !future.length);
  for (const [id,value] of [["tune",p.pitch??0],["attack",p.fadeIn??0],["release",p.fadeOut??0]] as const) { $<HTMLInputElement>("#"+id).value=String(value); updateKnob(id); }
  drawWave();
}
function updateKnob(id: string) {
  const input = $<HTMLInputElement>("#" + id);
  const angle =
    ((Number(input.value) - Number(input.min)) /
      (Number(input.max) - Number(input.min))) *
      270 -
    135;
  input.parentElement!.style.setProperty("--angle", `${angle}deg`);
  const out = $("#" + id + "-value");
  out.textContent =
    id === "sr"
      ? `${(Number(input.value) / 1000).toFixed(1)}k`
      : id === "bits"
        ? input.value
        : id === "speed" || id === "stretch"
          ? `${Number(input.value).toFixed(2)}×`
          : id === "start" || id === "end"
            ? `${Math.round(Number(input.value) * 100)}%`
            : Number(input.value).toFixed(2);
}
function drawWave() {
  const canvas = $<HTMLCanvasElement>("#waveform"),
    ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, 780, 66);
  const p = pads[selected];
  ctx.fillStyle = "#f4c65e";
  if (!p.buffer) {
    ctx.font = "20px monospace";
    ctx.fillText("LOAD WAV → READY TO SAMPLE", 45, 41);
    return;
  }
  const preview=canvas.closest("dialog") && pendingLevel?.buffer===p.buffer
    ? pendingLevel.percent*normalPeak/(100*samplePeak(p.buffer)) : 1;
  const data = p.buffer.getChannelData(0);
  ctx.fillStyle = "#49320e";
  ctx.fillRect(0, 0, 780 * (p.reverse?1-p.end:p.start), 66);
  ctx.fillRect(780 * (p.reverse?1-p.start:p.end), 0, 780 * (p.reverse?p.start:1-p.end), 66);
  ctx.strokeStyle = "#ffc65a";
  ctx.beginPath();
  for (let x = 0; x < 780; x++) {
    let peak = 0;
    const from = Math.floor((x * data.length) / 780),
      to = Math.floor(((x + 1) * data.length) / 780);
    for (let i = from; i < to; i += Math.max(1, Math.floor((to - from) / 80)))
      peak = Math.max(peak, Math.abs(data[p.reverse ? data.length-1-i : i]));
    peak*=preview;
    ctx.moveTo(x, 33 - peak * 30);
    ctx.lineTo(x, 33 + peak * 30);
  }
  ctx.stroke();
  ctx.fillStyle = "#efffb9";
  ctx.fillRect(780 * (p.reverse?1-p.end:p.start), 0, 2, 66);
  ctx.fillRect(780 * (p.reverse?1-p.start:p.end) - 2, 0, 2, 66);
  // The main display and editor share the same peak and fade geometry.
  const dur=p.buffer.duration*(p.stretch??1);
  const a=780*(p.reverse?1-p.end:p.start),b=780*(p.reverse?1-p.start:p.end);
  const left=a+Math.min((b-a)/2,780*(p.fadeIn??0)/dur);
  const right=b-Math.min((b-a)/2,780*(p.fadeOut??0)/dur);
  const y=33-29.7*Math.min(1,samplePeak(p.buffer)*preview/normalPeak);
  if(!canvas.closest("dialog")){
    ctx.save();
    ctx.strokeStyle="#fff0cb";
    ctx.shadowColor="#211506";
    ctx.shadowBlur=2;
    ctx.beginPath();
    ctx.moveTo(a,64);
    ctx.lineTo(left,y);
    ctx.lineTo(right,y);
    ctx.lineTo(b,64);
    ctx.stroke();
    ctx.restore();
  }else{
    envelope.setAttribute("points",`${a},64 ${left},${y} ${right},${y} ${b},64`);
    // Leave the trim handles exposed, even when both fades are zero.
    const inset=Math.min(28,(b-a)/4);
    const start=Math.max(left,a+inset),end=Math.min(right,b-inset);
    peakLine.style.left=(start+end)/15.6+"%";
    peakLine.style.width=Math.max(0,end-start)/7.8+"%";
    peakLine.style.top=y/66*100+"%";
    ctx.fillStyle="#ffcb56";
    for(const [edge,direction,fade] of [[a,1,p.fadeIn],[b,-1,p.fadeOut]] as const){
      const handle=edge+direction*Math.min((b-a)/2,780*(fade??0)/dur);
      ctx.beginPath();ctx.moveTo(edge,0);ctx.lineTo(edge+direction*14,0);ctx.lineTo(edge,7);ctx.fill();
      ctx.fillRect(handle-(direction<0?10:0),61,10,5);
      ctx.globalAlpha=.23;
      ctx.beginPath();ctx.moveTo(edge,36);ctx.lineTo(handle,66);ctx.lineTo(edge,66);ctx.fill();
      ctx.globalAlpha=1;
    }
  }
  const position = engine.playbackPosition(selected);
  if (position !== undefined) {
    ctx.fillStyle = "#fff6cb";
    ctx.fillRect(
      ((p.reverse?1-p.end:p.start) + position * (p.end - p.start)) * 780,
      0,
      2,
      66,
    );
  }
}
async function safely(fn: () => void | Promise<void>) {
  try {
    await fn();
  } catch (e) {
    message(e instanceof Error ? e.message : String(e));
    console.error(e);
  }
}
async function ready() {
  await engine.init();
  engine.degrade(sr, bits);
  engine.volume(Number($<HTMLInputElement>("#master").value));
  engine.effects("delay", delayOn, delayAmount);
  engine.effects("reverb", reverbOn, reverbAmount);
}
$("#load").onclick = () => $<HTMLInputElement>("#file").click();
$("#file").onchange = () =>
  safely(async () => {
    const input = $<HTMLInputElement>("#file");
    const files = Array.from(input.files ?? []);
    checkpoint();
    for (let i = 0; i < Math.min(files.length, 9); i++) {
      const id = (selected + i) % 9;
      if (!/\.wav$/i.test(files[i].name))
        throw new Error("Please choose a WAV file");
      if (pads[id].buffer && !confirm(`Replace audio on pad ${id+1}?`)) continue;
      await engine.import(files[i], id);
    }
    await ready();
    render();
    message(`${files.length} WAV LOADED · CLICK PAD TO PLAY`);
    input.value = "";
  });
document.querySelectorAll<HTMLElement>("[data-trigger]").forEach(
  (el) =>
    (el.onclick = (e) =>
      safely(async () => {
        const id = Number(el.dataset.trigger);
        select(id);
        if (recordBusy) return;
        if (audioInput.recording) {
          if (recordPad === id) await finishRecording();
          else message("FINISH RECORDING ON PAD " + (recordPad + 1));
          return;
        }
        if (!pads[id].buffer && !midiEditor?.timeline.armed) {
          openRecordingSource(id);
          return;
        }
        await ready();
        if (midiEditor?.timeline.armed) {
          if ((e as MouseEvent).detail === 0) {
            await midiEditor.perform(selected, 1, `click:${selected}`);
            midiEditor.release(`click:${selected}`);
          }
          return;
        }
        await hitPad(id, (e as MouseEvent).shiftKey);
        message(
          pads[selected].buffer
            ? "PAD " +
                String(selected + 1).padStart(2, "0") +
                " · " +
                (pads[selected].armed ? "CYCLE ARMED" : "ONE SHOT / DISARMED")
            : "PRESS LOAD TO IMPORT A WAV",
        );
      })),
);
document.querySelectorAll<HTMLElement>("[data-trigger]").forEach((el) => {
  el.onpointerdown = (e) => {
    if (!midiEditor?.timeline.armed || e.button !== 0) return;
    const id = Number(el.dataset.trigger);
    select(id);
    el.setPointerCapture(e.pointerId);
    safely(() =>
      midiEditor!.perform(
        id,
        1,
        `pointer:${e.pointerId}`,
        midiEditor!.audioTime(e.timeStamp),
      ),
    );
  };
  el.onpointerup = (e) =>
    midiEditor?.release(
      `pointer:${e.pointerId}`,
      midiEditor.audioTime(e.timeStamp),
    );
  el.onpointercancel = (e) => midiEditor?.release(`pointer:${e.pointerId}`);
});
function randomize(id: number) {
  checkpoint();
  Object.assign(pads[id], randomCounts());
  engine.changed(id);
  render();
  message("RND · COUNTS SET UNTIL CHANGED");
}
document
  .querySelectorAll<HTMLElement>("[data-rnd]")
  .forEach((el) => (el.onclick = () => randomize(Number(el.dataset.rnd))));
$("#lcd-rnd").onclick = () => randomize(selected);
document.querySelectorAll<HTMLElement>("[data-count]").forEach(
  (el) =>
    (el.onclick = () => {
      select(Number(el.dataset.id));
      const key = el.dataset.count === "play" ? "play-count" : "rest-count";
      $<HTMLInputElement>("#" + key).focus();
      $<HTMLInputElement>("#" + key).select();
    }),
);
for (const key of ["play", "rest"] as const) {
  $("#" + key + "-count").onchange = () => {
    const value = Number($<HTMLInputElement>("#" + key + "-count").value);
    if (!Number.isFinite(value)) {
      render();
      return;
    }
    checkpoint();
    pads[selected][key] = Math.max(
      key === "play" ? 1 : 0,
      Math.min(99, Math.round(value)),
    );
    engine.changed(selected);
    render();
  };
}
$("#loop").onclick = () => openPadSequence(selected);
for (const key of ["start", "end", "speed", "stretch"] as const) {
  $("#" + key).onpointerdown = () => checkpoint();
  $("#" + key).oninput = () => {
    const p = pads[selected],
      v = Number($<HTMLInputElement>("#" + key).value);
    p[key] =
      key === "start"
        ? Math.min(p.end - 0.001, v)
        : key === "end"
          ? Math.max(p.start + 0.001, v)
          : v;
    engine.changed(selected);
    render();
  };
}
$("#f0").onclick = () => {
  message("TRIM · START / END SET THE AUDIBLE REGION");
  $<HTMLInputElement>("#start").focus();
};
$("#f1").onclick = () => {
  checkpoint();
  pads[selected].reverse = !pads[selected].reverse;
  if (pads[selected].reverse) pads[selected].pingPong = false;
  engine.changed(selected);
  render();
  message(pads[selected].reverse ? "REVERSE ON" : "REVERSE OFF");
};
$("#f2").onclick = () => $<HTMLInputElement>("#speed").focus();
$("#f3").onclick = () => {
  $<HTMLInputElement>("#stretch").focus();
  message("GRANULAR STRETCH · EDIT FOR PITCH / FADES");
};
$("#f4").onclick = () => $<HTMLInputElement>("#sr").focus();
$("#f5").onclick = () => $<HTMLInputElement>("#delay").focus();
async function playTransport() {
  if(engine.clockSource==="dm")return;
  if(seqMode){await startSteps();return;}
  if (v2UI?.song.playing) {
    if (v2UI.song.paused) await v2UI.song.pause();
    return;
  }
  await midiEditor!.play();
}
async function pauseTransport() {
  if(engine.clockSource==="dm")return;
  if(seqMode){await toggleStepPause();return;}
  if (v2UI?.song.playing) {
    await v2UI.song.pause();
    return;
  }
  if (engine.status === "paused") await midiEditor!.play();
  else await midiEditor!.pause();
}
async function stopTransport() {
  seqRunning=false;seqPaused=false;
  if (v2UI?.song.playing || v2UI?.song.pending) await v2UI.song.stop();
  else await midiEditor!.stop();
}
$("#play").onclick = () =>
  safely(async () => {
    await ready();
    await playTransport();
    message("TRANSPORT · PLAY");
  });
$("#pause").onclick = () => safely(() => pauseTransport());
$("#stop").onclick = () =>
  safely(async () => {
    if (v2UI?.inputOwned) await v2UI.finishHeld();
    else await finishRecording();
    if (v2UI?.resampling) await v2UI.finishResample();
    await stopTransport();await engine.stopAndDisarm();render();
    message("STOP · ALL PADS DISARMED");
  });
$("#master").oninput = () => { engine.volume(Number($<HTMLInputElement>("#master").value)); updateKnob("master"); };
updateKnob("master");
$("#pad-level").oninput = () =>
  engine.level(selected, Number($<HTMLInputElement>("#pad-level").value));
for (const id of ["sr", "bits"])
  $("#" + id).oninput = () => {
    sr = Number($<HTMLInputElement>("#sr").value);
    bits = Number($<HTMLInputElement>("#bits").value);
    engine.degrade(sr, bits);
    updateKnob(id);
  };
for (const [id, rate, depth] of [
  ["era80", 26000, 12],
  ["era90", 44100, 16],
  ["era00", 48000, 24],
] as const) {
  $("#" + id).onclick = () => {
    sr = rate;
    bits = depth;
    $<HTMLInputElement>("#sr").value = String(sr);
    $<HTMLInputElement>("#bits").value = String(bits);
    Object.assign(studio.fx, {
      characterBypass: false,
      bandwidth: id === "era80" ? 10500 : id === "era90" ? 18500 : 22000,
      saturation: id === "era80" ? 0.18 : id === "era90" ? 0.035 : 0,
    });
    engine.setFX(studio.fx);
    engine.degrade(sr, bits);
    ["era80", "era90", "era00"].forEach((x) =>
      $("#" + x).classList.toggle("lit", x === id),
    );
    updateKnob("sr");
    updateKnob("bits");
  };
}
for (const kind of ["delay", "reverb"] as const) {
  $("#" + kind + "-on").onclick = () => {
    if (kind === "delay") delayOn = !delayOn;
    else reverbOn = !reverbOn;
    const on = kind === "delay" ? delayOn : reverbOn;
    $("#" + kind + "-on").classList.toggle("lit", on);
    engine.effects(kind, on, kind === "delay" ? delayAmount : reverbAmount);
  };
  $("#" + kind).oninput = () => {
    const value = Number($<HTMLInputElement>("#" + kind).value);
    if (kind === "delay") delayAmount = value;
    else reverbAmount = value;
    updateKnob(kind);
    engine.effects(kind, kind === "delay" ? delayOn : reverbOn, value);
  };
}
$("#copy").onclick = () => {
  clipboard = settings(pads[selected]);
  message("PAD SETTINGS COPIED · AUDIO RETAINED ON ORIGINAL PAD");
};
$("#paste").onclick = () => {
  if (!clipboard) return message("COPY PAD SETTINGS FIRST");
  checkpoint();
  const { id, name, ...s } = clipboard;
  Object.assign(pads[selected], padDefaults, s, { mode: modeOf(clipboard) });
  engine.changed(selected);
  render();
  message("PAD SETTINGS PASTED");
};
$("#undo").onclick = () => {
  const previous = history.pop();
  if (previous) {
    future.push(pads.map((p) => ({ ...p })));
    apply(previous);
  }
};
$("#redo").onclick = () => {
  const next = future.pop();
  if (next) {
    history.push(pads.map((p) => ({ ...p })));
    apply(next);
  }
};
$("#clear").onclick = () => {
  if (!pads[selected].buffer || audioInput.recording || v2UI?.resampling || !confirm(`Clear sample on pad ${selected+1}?`)) return;
  checkpoint();
  engine.cancel(selected);
  Object.assign(pads[selected], {
    buffer: null,
    name: "Empty Pad",
    armed: false,
  });
  render();
  message("PAD AUDIO CLEARED · CANNOT UNDO AUDIO REMOVAL");
};
$("#save").title =
  "Save complete project + audio. Shift-click exports legacy settings.";
$("#save").onclick = (event) => {
  if (!event.shiftKey) {
    safely(() => midiEditor!.exportProject());
    return;
  }
  const blob = new Blob(
    [
      JSON.stringify(
        {
          product: "GMC-9000",
          pads: pads.map(settings),
          sr,
          bits,
          delayOn,
          reverbOn,
          delayAmount,
          reverbAmount,
        },
        null,
        2,
      ),
    ],
    { type: "application/json" },
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "GMC-9000-settings.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  message("SETTINGS EXPORTED · WAV AUDIO NOT INCLUDED");
};
$("#menu").onclick = () => {
  $<HTMLDialogElement>("#menu-dialog").showModal();
};
$("#edit").onclick = () => message("EDIT · F2 REVERSE / START / END / SPEED");
$("#left").onclick = () => select(selected - 1);
$("#right").onclick = () => select(selected + 1);
$("#up").onclick = () => select(selected + 3);
$("#down").onclick = () => select(selected - 3);
$("#data-wheel").onclick = () => select(selected + 1);
$("#data-wheel").onwheel = (e) => {
  e.preventDefault();
  checkpoint();
  pads[selected].play = Math.max(
    1,
    Math.min(99, pads[selected].play + (e.deltaY < 0 ? 1 : -1)),
  );
  engine.changed(selected);
  render();
};
window.addEventListener("keydown", (e) => {
  if (
    v2UI?.exporting ||
    e.repeat ||
    e.ctrlKey ||
    e.altKey ||
    e.metaKey ||
    (e.target as HTMLElement).matches(
      "input,select,textarea,[contenteditable=true]",
    ) ||
    $<HTMLDialogElement>("#menu-dialog").open ||
    $<HTMLDialogElement>("#midi-editor")?.open
  )
    return;
  const digit = /^Numpad[1-9]$/.test(e.code) ? e.code.slice(-1) : e.key;
  if (/^[1-9]$/.test(digit)) {
    e.preventDefault();
    select(Number(digit) - 1);
    safely(async () => {
      await ready();
      const id = Number(digit) - 1;
      if (midiEditor!.timeline.armed)
        await midiEditor!.perform(
          id,
          1,
          `key:${e.code}`,
          midiEditor!.audioTime(e.timeStamp),
        );
      else await hitPad(id, e.shiftKey);
    });
  }
  if (e.code === "Space") {
    e.preventDefault();
    safely(async () => {
      await ready();
      if (engine.status === "playing") await pauseTransport();
      else await playTransport();
    });
  }
});
window.addEventListener("keyup", (e) =>
  midiEditor?.release(`key:${e.code}`, midiEditor.audioTime(e.timeStamp)),
);
// Cache waveform peaks by audio buffer; playback updates only the small overlay.
const padPeaks = new WeakMap<AudioBuffer, Float32Array>();
function drawPadPreview(el: HTMLElement, p: Pad, position?: number) {
  let canvas = el.querySelector<HTMLCanvasElement>(".pad-wave");
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.className = "pad-wave";
    canvas.width = 220;
    canvas.height = 64;
    canvas.setAttribute("aria-hidden", "true");
    el.querySelector(".pad-state")!.before(canvas);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, 220, 64);
  if (!p.buffer) return;
  let peaks = padPeaks.get(p.buffer);
  if (!peaks) {
    peaks = new Float32Array(220);
    const data = p.buffer.getChannelData(0);
    for (let x = 0; x < 220; x++) {
      const a = Math.floor(x * data.length / 220);
      const b = Math.floor((x + 1) * data.length / 220);
      for (let j = a; j < b; j += Math.max(1, Math.floor((b-a)/96)))
        peaks[x] = Math.max(peaks[x], Math.abs(data[j]));
    }
    padPeaks.set(p.buffer, peaks);
  }
  ctx.strokeStyle = "#efb94d";
  ctx.beginPath();
  for (let x = 0; x < 220; x++) {
    const h = Math.max(1, peaks[p.reverse ? 219-x : x] * 29);
    ctx.moveTo(x + .5, 32-h);
    ctx.lineTo(x + .5, 32+h);
  }
  ctx.stroke();
  ctx.fillStyle = "transparent";
  ctx.fillRect(0,0,p.start*220,64);
  ctx.fillRect(p.end*220,0,(1-p.end)*220,64);
  if (position !== undefined) {
    ctx.fillStyle = "#fff1bd";
    ctx.fillRect(((p.reverse?1-p.end:p.start)+position*(p.end-p.start))*220,0,2,64);
  }
}
installViewportFit();
setInterval(() => {
  document.querySelectorAll<HTMLElement>(".pad").forEach((el) => {
    const id = Number(el.dataset.pad),
      p = pads[id],
      phase = engine.phase(id);
    el.classList.toggle("empty", !p.buffer);
    el.classList.toggle("capturing", audioInput.recording && recordPad === id);
    el.classList.toggle("recording", audioInput.recording && recordPad === id);
    drawPadPreview(el, p, engine.playbackPosition(id));
    el.classList.toggle(
      "playing",
      engine.playbackPosition(id)!==undefined && engine.context?.state==="running",
    );
    const modeLabel=el.querySelector(".pad-mode-label") ?? (()=>{const n=document.createElement("span");n.className="pad-mode-label";el.querySelector(".pad-heading")!.append(n);return n;})();
    const manual=modeOf(p)==="ONE SHOT";
    if(el.dataset.manual!==String(manual)){
      el.dataset.manual=String(manual);
      timelineLengths[id].parentElement!.querySelectorAll<HTMLButtonElement|HTMLInputElement>("button,input").forEach(control=>control.disabled=manual);
    }
    const modeText=manual||seqMode?"ONE SHOT":p.buffer?(p.pingPong?"PING PONG":p.reverse?"REVERSE":sequenceRepeats(p)?"REPEAT":"PLAY ONCE"):"";
    if(modeLabel.textContent!==modeText)modeLabel.textContent=modeText;
    el.querySelector(".pad-state")!.textContent = !p.buffer
      ? (audioInput.recording && recordPad === id ? `REC ${Math.max(0,engine.context.currentTime-audioInput.captureStarted).toFixed(1)}s · TAP TO FINISH` : "EMPTY · TAP TO RECORD")
      : manual && el.classList.contains("playing") ? p.buffer.duration.toFixed(2)+" SEC · PLAYING"
      : !p.armed
        ? `${p.buffer.duration.toFixed(2)} SEC · READY`
        : engine.status === "paused"
          ? `${p.buffer.duration.toFixed(2)} SEC · PAUSED`
          : engine.status === "stopped"
            ? `${p.buffer.duration.toFixed(2)} SEC · READY`
            : phase?.audible
              ? `${p.buffer.duration.toFixed(2)} SEC · PLAYING`
              : `${p.buffer.duration.toFixed(2)} SEC · REST`;
  });
  $("#play").classList.toggle("lit", engine.status === "playing");
  $("#pause").classList.toggle("lit", engine.status === "paused");
  $("#engine-state").textContent = engine.context
    ? `AUDIO ${engine.status.toUpperCase()} · ${engine.context.sampleRate / 1000} kHz`
    : "AUDIO STANDBY";
  drawWave();
}, 60);
for (const id of [
  "start",
  "end",
  "speed",
  "stretch",
  "sr",
  "bits",
  "delay",
  "reverb",
])
  updateKnob(id);
render();
// Explicit adapter surface; no DS-9 connection or synchronization is implemented.
export const transport = {
  play: () => playTransport(),
  pause: () => pauseTransport(),
  stop: () => stopTransport(),
  trigger: (pad: number) => {
    if (!Number.isInteger(pad) || pad < 0 || pad > 8)
      throw new RangeError("Pad must be 0–8");
    return engine.trigger(pad, true);
  },
};

// Hardware I/O is opt-in; no microphone or MIDI permissions on page load.
let recordPad = 0,
  recordBusy = false;
let overdubSource: Pad | null = null;
function ioMessage(text: string) {
  $("#io-status").textContent = text;
  message(text);
}
async function refreshDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [id, kind] of [
    ["audio-input", "audioinput"],
    ["audio-output", "audiooutput"],
  ] as const) {
    const select = $<HTMLSelectElement>("#" + id),
      value = select.value;
    select.replaceChildren(new Option("System default", ""));
    devices
      .filter((d) => d.kind === kind)
      .forEach((d, i) =>
        select.add(new Option(d.label || `${kind} ${i + 1}`, d.deviceId)),
      );
    select.value = Array.from(select.options).some((o) => o.value === value)
      ? value
      : "";
  }
  const output = engine.context as AudioContext & {
    setSinkId?: (id: string) => Promise<void>;
  };
  $<HTMLSelectElement>("#audio-output").disabled = !output.setSinkId;
  $("#output-support").textContent = output.setSinkId
    ? "Choose the output interface above. No input monitoring unless enabled."
    : "Output selection unavailable: choose your audio interface in Windows Settings → System → Sound.";
}
$("#devices").onclick = () =>
  safely(async () => {
    await ready();
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Audio input requires HTTPS and a supported browser");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await refreshDevices();
  });
$("#input-connect").onclick = () =>
  safely(async () => {
    await ready();
    await audioInput.connect($<HTMLSelectElement>("#audio-input").value);
    $<HTMLInputElement>("#monitor").checked = false;
    await refreshDevices();
    ioMessage("INPUT CONNECTED · MONITOR OFF · REC TO CAPTURE");
  });
$("#input-disconnect").onclick = () =>
  safely(() => {
    audioInput.disconnect();
    $<HTMLInputElement>("#monitor").checked = false;
    ioMessage("INPUT DISCONNECTED");
  });
$("#monitor").onchange = () => {
  const box = $<HTMLInputElement>("#monitor");
  if (!audioInput.stream) {
    box.checked = false;
    ioMessage("Connect an input first");
    return;
  }
  audioInput.monitoring(box.checked);
};
$("#audio-output").onchange = () =>
  safely(async () => {
    await ready();
    const c = engine.context as AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    };
    if (!c.setSinkId)
      throw new Error("Choose your output in Windows sound settings");
    await c.setSinkId($<HTMLSelectElement>("#audio-output").value);
    ioMessage("AUDIO OUTPUT SELECTED");
  });
async function finishRecording() {
  if (!audioInput.recording || recordBusy) return;
  recordBusy = true;
  try {
    let buffer = await audioInput.stop();
    if (buffer && overdubSource?.buffer) {
      const old = overdubSource,
        original = preparedRegion({
          ...old,
          fadeIn: Math.max(old.fadeIn ?? 0, 1 / old.buffer!.sampleRate),
        })!;
      const c = new OfflineAudioContext(
        2,
        Math.ceil(
          Math.max(
            buffer.duration,
            ((old.end - old.start) *
              old.buffer!.duration *
              (old.stretch ?? 1)) /
              old.speed,
          ) * buffer.sampleRate,
        ),
        buffer.sampleRate,
      );
      const source = c.createBufferSource();
      source.buffer = original;
      source.playbackRate.value = old.speed;
      source.connect(c.destination);
      source.start(
        0,
        original === old.buffer
          ? (old.reverse ? 1 - old.end : old.start) * old.buffer!.duration
          : 0,
        original === old.buffer
          ? (old.end - old.start) * old.buffer!.duration
          : original.duration,
      );
      const mic = c.createBufferSource();
      mic.buffer = buffer;
      mic.connect(c.destination);
      mic.start();
      buffer = await c.startRendering();
    }
    const wasOverdub = !!overdubSource;
    overdubSource = null;
    if (buffer) {
      checkpoint();
      engine.cancel(recordPad);
      Object.assign(pads[recordPad], {
        buffer,
        name: wasOverdub
          ? `Overdub ${recordPad + 1}`
          : `Recording ${recordPad + 1}`,
        start: 0,
        end: 1,
        armed: false,
        ...(wasOverdub
          ? {
              pitch: 0,
              stretch: 1,
              reverse: false,
              fadeIn: 0,
              fadeOut: 0,
              crossfade: 0.01,
            }
          : {}),
      });
      render();
      ioMessage(
        `RECORDED ${buffer.duration.toFixed(2)} SEC TO PAD ${recordPad + 1}`,
      );
    } else ioMessage("No input audio captured");
  } finally {
    recordBusy = false;
    $("#rec").classList.remove("recording");
  }
}
$("#rec").onclick = () =>
  safely(async () => {
    if (v2UI?.inputOwned) {
      await v2UI.finishHeld();
      return;
    }
    if (recordBusy) return;
    if (audioInput.recording) {
      await finishRecording();
      return;
    }
    recordBusy = true;
    try {
      await ready();
      recordPad = selected;
      await stopTransport();
      if (pads[recordPad].buffer && !overdubSource && !confirm("Replace selected pad audio?")) return;
      if (!audioInput.source)
        await audioInput.connect($<HTMLSelectElement>("#audio-input").value);
      await audioInput.start();
      if (overdubSource) await engine.trigger(recordPad, true);
      $("#rec").classList.add("recording");
      ioMessage(
        `RECORDING INPUT TO PAD ${recordPad + 1} · REC / STOP TO FINISH`,
      );
    } catch (error) {
      overdubSource = null;
      throw error;
    } finally {
      recordBusy = false;
    }
  });
$("#overdub").onclick = () => {
  if (audioInput.recording) {
    $("#rec").click();
    return;
  }
  const p = pads[selected];
  if (!p.buffer) {
    message("Load or record a sample before overdubbing");
    return;
  }
  overdubSource = { ...p };
  $("#rec").click();
};
const midi = new MidiLearn(
  (target, value, trigger, info) => {
    if (v2UI?.exporting) return;
    safely(async () => {
      if (target.startsWith("pad:")) {
        if (info?.release) {
          midiEditor?.release(info.key, midiEditor.audioTime(info.timestamp));
          return;
        }
        if (!trigger) return;
        const id = Number(target.split(":")[1]);
        if (!Number.isInteger(id) || id < 0 || id > 8) return;
        select(id);
        await ready();
        if (midiEditor!.timeline.armed)
          await midiEditor!.perform(
            id,
            value,
            info?.key ?? `midi:${id}`,
            info ? midiEditor!.audioTime(info.timestamp) : undefined,
          );
        else await engine.trigger(id, true, value);
        return;
      }
      if (target === "level") {
        engine.level(selected, value);
        render();
        return;
      }
      const id = target === "master" ? "master" : target;
      const input = document.getElementById(id) as HTMLInputElement | null;
      if (!input || (input.type !== "range" && input.type !== "number")) return;
      const min = Number(input.min),
        max = Number(input.max),
        step = Number(input.step) || 1;
      input.value = String(
        min + Math.round((value * (max - min)) / step) * step,
      );
      input.dispatchEvent(
        new Event(input.type === "number" ? "change" : "input", {
          bubbles: true,
        }),
      );
    });
  },
  (text) => {
    $("#midi-status").textContent = text;
  },
);
$("#midi-connect").onclick = () =>
  safely(async () => {
    await ready();
    await midi.connect();
  });
$("#midi-learn").onclick = () => {
  if (!midi.access) {
    $("#midi-status").textContent = "Connect MIDI first";
    return;
  }
  midi.learning = $<HTMLSelectElement>("#midi-target").value;
  $("#midi-status").textContent =
    `Learning ${midi.learning}: press a note or move a CC controller`;
};
$("#midi-clear").onclick = () => midi.clear();
$<HTMLSelectElement>("#midi-target").onchange = () => {
  midi.learning = null;
};
$("#menu-dialog").addEventListener("close", () => {
  midi.learning = null;
});
window.addEventListener("pagehide", () => {
  audioInput.stream?.getTracks().forEach((t) => t.stop());
});

// Per-instance event adapter: independent of Microseq or any host implementation.
midiEditor = new MidiEditor({
  ready,
  render,
  canLoad: (): boolean =>
    !audioInput.recording &&
    !recordBusy &&
    !v2UI?.resampling &&
    !v2UI?.inputOwned,
  globals: () => ({
    sr,
    bits,
    master: Number($<HTMLInputElement>("#master").value),
    delayOn,
    reverbOn,
    delayAmount,
    reverbAmount,
  }),
  applyGlobals: (g, when = engine.context?.currentTime ?? 0) => {
    sr = g.sr;
    bits = g.bits;
    delayOn = g.delayOn;
    reverbOn = g.reverbOn;
    delayAmount = g.delayAmount;
    reverbAmount = g.reverbAmount;
    for (const [id, value] of Object.entries({
      sr,
      bits,
      master: g.master,
      delay: delayAmount,
      reverb: reverbAmount,
    })) {
      $<HTMLInputElement>("#" + id).value = String(value);
      updateKnob(id);
    }
    $("#delay-on").classList.toggle("lit", delayOn);
    $("#reverb-on").classList.toggle("lit", reverbOn);
    engine.degrade(sr, bits, when);
    engine.volume(g.master, when);
    engine.effects("delay", delayOn, delayAmount, when);
    engine.effects("reverb", reverbOn, reverbAmount, when);
  },
});
export const midiSession = midiEditor;
document.addEventListener("input", () => midiEditor?.changed());
document.addEventListener("change", () => midiEditor?.changed());

export const appUI = {
  selected: () => selected,
  select,
  render,
  checkpoint,
  ready,
  finishRecording,
  midi: midiEditor,
};
export const v2UI: StudioUI = new StudioUI(appUI);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, {
        scope: import.meta.env.BASE_URL,
      })
      .catch(() =>
        message("Offline cache unavailable; export a project for backup."),
      );
  });
}

for (const [id,key] of [["tune","pitch"],["attack","fadeIn"],["release","fadeOut"]] as const) {
  $("#"+id).onpointerdown=()=>checkpoint();
  $("#"+id).oninput=()=>{pads[selected][key]=Number($<HTMLInputElement>("#"+id).value);engine.changed(selected);updateKnob(id);};
}
for (const [id,key] of [["cutoff","filter"],["resonance","resonance"],["delay-time","delayTime"],["delay-feedback","delayFeedback"]] as const) {
  $("#"+id).oninput=()=>{studio.fx[key]=Number($<HTMLInputElement>("#"+id).value);if(key==="filter")studio.fx.filterBypass=false;engine.setFX(studio.fx);updateKnob(id);};
  updateKnob(id);
}
$("#front-record").onclick=()=>$("#rec").click();
$("#front-import").onclick=()=>$("#load").click();
$("#front-resample").onclick=()=>$("#quick-resample").click();
$("#front-export").onclick=()=>$("#v2-export-pad").click();
$("#normalise").onclick=()=>safely(async()=>{
 const p=pads[selected], b=p.buffer;if(!b)return message("NO SAMPLE");
 const peak=samplePeak(b);
 if(!peak)return message("SILENT SAMPLE");
 await ready();checkpoint();const out=engine.context!.createBuffer(b.numberOfChannels,b.length,b.sampleRate);
 for(let c=0;c<b.numberOfChannels;c++){const a=b.getChannelData(c),d=out.getChannelData(c);for(let i=0;i<a.length;i++)d[i]=a[i]*normalPeak/peak;}
 p.buffer=out;engine.changed(selected);render();message("NORMALISED · UNDO AVAILABLE");
});
$("#silence").onclick=()=>{const p=pads[selected],b=p.buffer;if(!b)return message("NO SAMPLE");let a=b.length,z=-1;for(let c=0;c<b.numberOfChannels;c++){const d=b.getChannelData(c);for(let i=0;i<d.length;i++)if(Math.abs(d[i])>.003){a=Math.min(a,i);z=Math.max(z,i);}}if(z<=a)return message("NO AUDIBLE REGION");checkpoint();p.start=a/b.length;p.end=(z+1)/b.length;engine.changed(selected);render();message("SILENCE TRIMMED · UNDO AVAILABLE");};
$("#chop").onclick=()=>{const p=pads[selected];if(!p.buffer)return message("NO SAMPLE");const empty=pads.filter(x=>!x.buffer);if(!empty.length)return message("CLEAR EMPTY DESTINATION PADS FIRST");const n=Math.min(4,empty.length);checkpoint();for(let i=0;i<n;i++){const dest=empty[i];Object.assign(dest,{...p,id:dest.id,name:p.name+" "+(i+1),start:p.start+(p.end-p.start)*i/n,end:p.start+(p.end-p.start)*(i+1)/n,armed:false});engine.changed(dest.id);}render();message("CHOPPED TO "+n+" EMPTY PADS");};

$("#clear").addEventListener("click",()=>{},false);
const cyclePanel = $(".lcd-counts");
const cycleButton = document.createElement("button");
cycleButton.textContent = "CYCLE SETTINGS";
cycleButton.onclick = () => { cyclePanel.classList.toggle("expanded"); };
cyclePanel.before(cycleButton);
cycleButton.className = "cycle-toggle";
const stopLabel = $("#stop").closest("label")!;
stopLabel.firstChild!.textContent = "STOP ALL";

/* Performance console: relocate existing controls, preserving their handlers. */
const machine = $(".machine");
const editDialog = document.createElement("dialog");
editDialog.id = "sample-editor-dialog";
editDialog.innerHTML = '<div class="editor-heading">SAMPLE EDITOR <button id="close-sample-editor">DONE</button></div><div class="editor-content"></div>';
document.body.append(editDialog);
const editorContent = editDialog.querySelector(".editor-content")!;
const lcd = $(".lcd-case");
for(const selector of [".sample-edit",".front-envelope",".degradation",".front-filter",".effects",".mode-controls"]) editorContent.append($(selector));
const editOpen = document.createElement("button"); editOpen.textContent="EDIT SAMPLE"; editOpen.id="open-sample-editor";
const toolsBar = document.createElement("div"); toolsBar.className="console-tools"; toolsBar.append(editOpen,$("#front-import"),$("#front-resample"),$("#front-export")); machine.append(toolsBar);
function openSampleEditor(){
  waveSlot.append(wave);
  editDialog.showModal();
  refreshCharacter();
  refreshMode();
  syncEditor();
  drawWave();
}
editOpen.onclick=openSampleEditor;
$("#close-sample-editor").onclick=()=>editDialog.close();
editDialog.addEventListener("close",()=>{
  frontWave.append(wave);
  stopPreview();
  drawWave();
});
const wave = $<HTMLCanvasElement>("#waveform");
let fadeDrag: "fadeIn"|"fadeOut"|"start"|"end"|null=null;
// Upper handles trim source audio. Lower handles set fades in playback order.
wave.addEventListener("pointerdown",e=>{
  if(!editDialog.open){openSampleEditor();return;}
  const p=pads[selected];
  if(!p.buffer || !e.isPrimary)return;
  const r=wave.getBoundingClientRect(), x=(e.clientX-r.left)/r.width;
  const left=x<(p.reverse?1-(p.start+p.end)/2:(p.start+p.end)/2);
  const edge=left!==p.reverse?"start":"end";
  const distance=Math.abs((p.reverse?1-x:x)-p[edge])*r.width;
  fadeDrag=distance<24 && e.clientY-r.top<r.height/2?edge:left?"fadeIn":"fadeOut";
  checkpoint();
  wave.setPointerCapture(e.pointerId);
});
wave.addEventListener("pointermove",e=>{
  if(!fadeDrag || !wave.hasPointerCapture(e.pointerId))return;
  const p=pads[selected];
  if(!p.buffer)return;
  const r=wave.getBoundingClientRect(), x=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width));
  const raw=p.reverse?1-x:x;
  if(fadeDrag==="start")p.start=Math.max(0,Math.min(p.end-.001,raw));
  else if(fadeDrag==="end")p.end=Math.min(1,Math.max(p.start+.001,raw));
  else {
    const left=p.reverse?1-p.end:p.start,right=left+p.end-p.start;
    const span=fadeDrag==="fadeIn"?x-left:right-x;
    p[fadeDrag]=Math.round(1000*Math.max(0,Math.min((right-left)/2,span))*p.buffer.duration*(p.stretch??1))/1000;
  }
  syncEditor();
  render();
});
wave.addEventListener("pointerup",()=>{if(fadeDrag)engine.changed(selected);fadeDrag=null;});
wave.addEventListener("pointercancel",()=>{fadeDrag=null;});
const timeline=document.createElement("section");timeline.className="performance-view";timeline.innerHTML='<b>PERFORMANCE TIMELINE</b><div class="timeline-track"><canvas width="1400" height="250" aria-label="32-step performance timeline; select steps to toggle or select pad number to open the sequence"></canvas><div class="timeline-lengths"><span class="length-heading"><span>ALL</span><span>CLR</span><span title="Step length">LGT</span><span>REP</span><span>PROB</span></span></div></div>';machine.append(timeline);
const lengthColumn=timeline.querySelector(".timeline-lengths")!;
(lengthColumn as HTMLElement).style.cssText="flex:0 0 218px;width:218px;display:grid;grid-template-rows:12.48px repeat(9,15.6px);height:156px;";
const laneGrid="display:grid;grid-template-columns:repeat(2,minmax(0,1fr)) 38px repeat(2,minmax(0,1fr));gap:2px;align-items:center;min-width:0;";
lengthColumn.querySelector<HTMLElement>(".length-heading")!.style.cssText=laneGrid+"font-size:11px;";
const timelineLengths=pads.map((p,id)=>{
 const input=document.createElement("input");input.type="number";input.min="1";input.max="32";input.step="1";input.value=String(sequenceLengthOf(p));input.setAttribute("aria-label","Pad "+(id+1)+" sequence length");input.title="Pad "+(id+1)+" length (1–32)";input.dataset.padLength=String(id);const row=document.createElement("div");row.className="timeline-lane-controls";row.style.cssText=laneGrid;
 for(const [label,mode] of [["ALL","all"],["CLR","clear"]] as const){
   const b=document.createElement("button");b.textContent=label;
   b.onclick=()=>{checkpoint();fillLane(id,mode);render();};
   row.append(b);
 }
 row.append(input);const rep=document.createElement("button");rep.textContent="REP";rep.onclick=()=>{checkpoint();useSequence(pads[id]);engine.setSequenceRepeat(id,!sequenceRepeats(pads[id]));render();};rep.className="lane-repeat";
 const prob=document.createElement("button");prob.className="lane-probability";
 prob.onclick=()=>{checkpoint();cycleChance(id);render();};
 row.append(rep,prob);
 row.querySelectorAll("button").forEach(b=>b.style.cssText="height:14px;min-height:0;min-width:0;padding:0;font:10px/12px monospace;");lengthColumn.append(row);
 input.onchange=()=>{setPadLength(id,input.valueAsNumber);input.value=String(sequenceLengthOf(pads[id]));};
 input.onfocus=()=>input.select();
 input.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();input.blur();}else if(e.key==="Escape"){e.preventDefault();input.value=String(sequenceLengthOf(pads[id]));input.blur();}};
 return input;
});
const tc=timeline.querySelector("canvas")!,tx=tc.getContext("2d")!;
const mixer=document.createElement("section");mixer.className="console-mixer";machine.append(mixer);
const meters: HTMLMeterElement[]=[];
const mixerNames:HTMLElement[]=[];
const fxSendNote=document.createElement("aside");fxSendNote.className="pedalboard-note";fxSendNote.innerHTML='<strong>FX SEND</strong><span>TO PEDALBOARD A<br>(SF STUDIO)</span>';machine.append(fxSendNote);
function refreshMixerName(id:number){
 const display=mixerNames[id],name=pads[id].name||"Empty pad";
 const available=display.clientWidth;if(!available)return;
 if(display.dataset.name===name&&display.dataset.width===String(available))return;
 display.dataset.name=name;display.dataset.width=String(available);display.title=name;display.setAttribute("aria-label",name);
 const track=display.firstElementChild as HTMLElement,first=track.firstElementChild as HTMLElement,second=track.lastElementChild as HTMLElement;
 first.textContent=name;second.textContent=name;display.classList.remove("scrolling");
 const width=first.offsetWidth;
 if(width>available){display.style.setProperty("--name-distance",String(width+14)+"px");display.style.setProperty("--name-duration",Math.max(4,(width+14)/22)+"s");display.classList.add("scrolling");}
}
for(let id=0;id<9;id++){
 const ch=document.createElement("div");ch.className="mix-channel";ch.style.display="flex";ch.style.flexDirection="column";ch.innerHTML='<b>'+String(id+1).padStart(2,"0")+'</b><div class="mix-name-display"><div class="mix-name-track"><span></span><span aria-hidden="true"></span></div></div><div class="mix-rotaries" style="display:flex;flex-direction:row;width:100%;gap:2px;align-items:flex-start"><label style="flex:1;min-width:0;width:50%">PAN<input aria-label="Pan" type="range" min="-1" max="1" step=".01" value="0"></label><label style="flex:1;min-width:0;width:50%">FX SEND<input aria-label="FX send" type="range" min="0" max="1" step=".01" value="0"></label></div><div class="mix-switches"><button>M</button><button>S</button></div><div class="mix-fader"><input aria-label="Level" type="range" min="0" max="1" step=".01" value=".75"><meter min="0" max="1" value="0"></meter></div>';
 mixer.append(ch);mixerNames.push(ch.querySelector<HTMLElement>(".mix-name-display")!);refreshMixerName(id);const [pan,send,level]=Array.from(ch.querySelectorAll("input"));const [mute,solo]=Array.from(ch.querySelectorAll("button"));meters.push(ch.querySelector("meter")!);
 pan.oninput=()=>{pads[id].pan=Number(pan.value);engine.mix(id);};send.title="FX send · local effects when standalone; Pedalboard A in Sound Factory Studio";send.oninput=()=>{engine.sends[id]=Number(send.value);engine.mix(id);};level.oninput=()=>engine.level(id,Number(level.value));
 mute.onclick=()=>{engine.muted.has(id)?engine.muted.delete(id):engine.muted.add(id);mute.classList.toggle("lit",engine.muted.has(id));engine.mix(id);};
 solo.onclick=()=>{engine.soloed.has(id)?engine.soloed.delete(id):engine.soloed.add(id);solo.classList.toggle("lit",engine.soloed.has(id));pads.forEach(p=>engine.mix(p.id));};
}
document.fonts?.ready.then(()=>mixerNames.forEach((display,id)=>{delete display.dataset.name;refreshMixerName(id);}));
const meterData=new Float32Array(256);
// Rasterise the soft edge once per colour instead of blurring 288 steps on each redraw.
const stepTiles=new Map<string,HTMLCanvasElement>();
function stepTile(colour:string){
 const cached=stepTiles.get(colour);
 if(cached)return cached;
 const tile=document.createElement("canvas");tile.width=46;tile.height=24;
 const c=tile.getContext("2d")!;
 c.shadowColor=colour+"aa";c.shadowBlur=4;c.fillStyle=colour;
 c.fillRect(4,4,38,16);
 stepTiles.set(colour,tile);
 return tile;
}
const skippedHeads=new Uint8Array(9);
const timelineHeads=new Float32Array(9);
setInterval(()=>{
 timelineHeads.fill(-1);skippedHeads.fill(0);
 const now=engine.context?.currentTime??0;tx.clearRect(0,0,1400,250);tx.font="bold 16px monospace";tx.fillStyle="#d8c49b";for(let g=0;g<4;g++){const label=String(g*8+1).padStart(2,"0")+"–"+String(g*8+8).padStart(2,"0");tx.fillText(label,50+(g+.5)*1340/4-tx.measureText(label).width/2,15);}
 for(let id=0;id<9;id++){
 const y=20+id*25,p=pads[id];const recording=audioInput.recording&&recordPad===id,playing=engine.playbackPosition(id)!==undefined&&engine.context?.state==="running";const activeColor=recording?"#a6534b":playing?"#668d69":"#b88b39";const chEl=mixer.children[id];chEl.classList.toggle("playing",playing);chEl.classList.toggle("capturing",recording);const controls=timelineLengths[id].parentElement!;refreshChance(id);controls.querySelector(".lane-repeat")!.classList.toggle("lit",sequenceRepeats(p));tx.fillStyle=recording?"#482b28":playing?"#293d2d":"#29271e";tx.fillRect(50,y,1340,22);tx.fillStyle=id===selected?"#ffc044":"#d8c49b";tx.fillText(String(id+1).padStart(2,"0"),8,y+15);
 if(p.buffer){
 const x=50,z=1390,w=z-x;
 if(modeOf(p)==="CYCLE"){const lane=lanes[id],o=engine.origins.get(id),d=engine.stepDuration(id),running=engine.status!=="stopped"&&p.armed&&o!==undefined&&d>0&&now>=o;const mark=engine.sequenceMarks.get(id)?.filter(m=>m.time<=now).slice(-1)[0];const progress=running&&mark?Math.min(.999999,Math.max(0,(now-mark.time)/mark.duration)):0;const j=running&&mark?mark.index%lane.length:-1;
 const steps=lane.steps;
 if(j>=0&&steps[j]&&mark?.skipped&&now<mark.time+mark.duration)skippedHeads[id]=1;
 for(let k=0;k<32;k++){const edge=Math.round(x+k*w/32),a=edge+(k%8===0&&k>0?4:1);
 const cellWidth=Math.round(x+(k+1)*w/32)-a-((k+1)%8===0&&k<31?4:2);const skipped=k===j&&skippedHeads[id];
 if(k<lane.length&&steps[k]&&!skipped){
   tx.drawImage(stepTile(activeColor),a-4,y-1,cellWidth+8,24);
 }else{
   tx.fillStyle=k>=lane.length?"#1b1b16":skipped?"#777e85":"#393326";
   tx.fillRect(a,y+3,cellWidth,16);
 }
 if(k===j){const pos=p.pingPong&&mark?.audible?pingPongPosition(progress):progress;timelineHeads[id]=a+pos*(cellWidth);}}}else{
 const position=engine.playbackPosition(id);
 const v=engine.voices.filter(v=>v.pad===id&&v.start<=now&&v.end>now).slice(-1)[0];
 tx.fillStyle=position!==undefined?"#8b672b":"#393326";tx.fillRect(x,y+3,w,16);
 tx.strokeStyle="#a17c3d";tx.lineWidth=0.75;tx.strokeRect(x,y+3,w,16);
 tx.fillStyle="#c59a50";tx.fillRect(x,y+2,1,18);tx.fillRect(z-1,y+2,1,18);
 if(modeOf(p)==="ONE SHOT"&&position===undefined){tx.fillStyle="#efb64d";tx.fillText("ONE SHOT",x+10,y+16);}
 if(position!==undefined){
 const ping=!!p.pingPong&&!seqMode&&v?.owner!=="step16";
 const pos=p.reverse&&!ping?1-position:position;
 const head=x+Math.max(0,Math.min(1,pos))*w;
 tx.fillStyle="#c69a43";tx.fillRect(x+3,y+5,Math.max(0,head-x-3),12);
 timelineHeads[id]=head;
 }
 }
 }
 const ch=engine.channels[id];if(ch){ch.meter.getFloatTimeDomainData(meterData);let peak=0;for(const x of meterData)peak=Math.max(peak,Math.abs(x));meters[id].value=Math.min(1,peak);} 
 refreshMixerName(id);
 if(document.activeElement!==timelineLengths[id])timelineLengths[id].value=String(sequenceLengthOf(p));
 }
 for(let g=1;g<4;g++){const x=50+g*1340/4;tx.fillStyle="#b49b69";tx.fillRect(x-2,3,4,241);}
 // Paint last so adjacent steps and group dividers cannot cover the glow.
 tx.save();
 tx.shadowColor="rgba(255,215,120,.95)";
 tx.shadowBlur=6;
 tx.fillStyle="#fffbe0";
 for(let id=0;id<timelineHeads.length;id++){
   if(timelineHeads[id]<0)continue;
   tx.fillStyle=skippedHeads[id]?"#c5cbd0":"#fffbe0";
   tx.shadowColor=skippedHeads[id]?"#959ca3":"rgba(255,215,120,.95)";
   const x=Math.max(52,Math.min(1388,Math.round(timelineHeads[id])));
   tx.fillRect(x-2,22+id*25,4,18);
 }
 tx.restore();
},80);

/* Amber 10: contextual sample actions and compact performance navigation. */
const actionMenu=document.createElement("section");
actionMenu.className="sample-actions";
actionMenu.innerHTML="<b>SAMPLE MENU</b><div class='sample-action-grid'></div>";
editorContent.append(actionMenu);
const actionGrid=actionMenu.querySelector(".sample-action-grid")!;
function action(label:string,fn:()=>void){const b=document.createElement("button");b.textContent=label;b.onclick=fn;actionGrid.append(b);return b;}
function proxy(label:string,id:string){return action(label,()=>$("#"+id).click());}
action("LABEL",()=>{const name=prompt("Sample name",pads[selected].name);if(name?.trim()){checkpoint();pads[selected].name=name.trim();render();}});
action("CROP",()=>safely(async()=>{const p=pads[selected],b=p.buffer;if(!b)return;await engine.init();const a=Math.floor(p.start*b.length),z=Math.max(a+1,Math.floor(p.end*b.length));const out=engine.context.createBuffer(b.numberOfChannels,z-a,b.sampleRate);for(let c=0;c<b.numberOfChannels;c++)out.copyToChannel(b.getChannelData(c).slice(a,z),c);checkpoint();p.buffer=out;p.start=0;p.end=1;engine.changed(selected);render();}));
proxy("NORMALISE","normalise");proxy("TRIM SILENCE","silence");proxy("AUTO-CHOP","chop");
action("MAKE MONO",()=>safely(async()=>{const p=pads[selected],b=p.buffer;if(!b||b.numberOfChannels===1)return;await engine.init();const out=engine.context.createBuffer(1,b.length,b.sampleRate),d=out.getChannelData(0);for(let c=0;c<b.numberOfChannels;c++){const src=b.getChannelData(c);for(let i=0;i<d.length;i++)d[i]+=src[i]/b.numberOfChannels;}checkpoint();p.buffer=out;engine.changed(selected);render();}));
proxy("BOUNCE / RESAMPLE","front-resample");proxy("EXPORT","front-export");proxy("IMPORT","front-import");proxy("COPY","copy");proxy("PASTE","paste");proxy("UNDO","undo");proxy("REDO","redo");proxy("DELETE SAMPLE","clear");proxy("OVERDUB","overdub");
const modesBar=document.createElement("div");modesBar.className="sample-modes";
for(const label of ["PING PONG","REVERSE"]){const b=document.createElement("button");b.textContent=label;b.dataset.action=label;b.onclick=()=>{if(label==="SEQUENCE"){editDialog.close();openPadSequence(selected);}else changePlayback(label);};modesBar.append(b);}
const cross=document.createElement("label");cross.className="crossfade-setting";cross.innerHTML='X-FADE (s) <input type="number" min="0" max="10" step=".001" value="0">';const crossInput=cross.querySelector("input")!;crossInput.onchange=()=>{checkpoint();pads[selected].crossfade=Math.max(0,Math.min(10,Number(crossInput.value)||0));engine.changed(selected);};
editorContent.prepend(cross);
function refreshMode(){const p=pads[selected];modesBar.querySelectorAll("button").forEach(b=>refreshPlaybackButton(b,p));cyclePanel.classList.toggle("expanded",false);cross.hidden=false;if(document.activeElement!==crossInput)crossInput.value=String(p.crossfade??.01);}
setInterval(()=>{if(editDialog.open){refreshMode();syncEditor();}},120);
const nav=document.createElement("div");nav.className="performance-nav";machine.append(nav);
for(const [label,id] of [["MENU","menu"]] ){const b=document.createElement("button");b.textContent=label;b.onclick=()=>$("#"+id).click();nav.append(b);}
const globalMenu=document.createElement("dialog");globalMenu.className="global-actions-dialog";machine.append(globalMenu);const projectButton=document.createElement("button");projectButton.textContent="PROJECT";projectButton.onclick=()=>globalMenu.showModal();nav.append(projectButton);const closeProject=document.createElement("button");closeProject.textContent="CLOSE";closeProject.onclick=()=>globalMenu.close();closeProject.hidden=true;globalMenu.append(closeProject);
for(const [label,id] of [["LOAD","project-load"],["SAVE","project-export"]]){const b=document.createElement("button");b.textContent=label;b.onclick=()=>{globalMenu.close();$("#"+id).click();};globalMenu.append(b);}

/* Amber 11: hardware-style mixer controls and pad order. */
document.querySelectorAll<HTMLElement>(".pad").forEach(el=>{const id=Number(el.dataset.pad);el.style.order=String((2-Math.floor(id/3))*3+id%3);});
document.querySelectorAll<HTMLElement>(".mix-channel label").forEach(label=>{
 const input=label.querySelector("input")!;const dial=document.createElement("span");dial.className="mix-dial";dial.innerHTML="<i></i>";label.append(dial);dial.append(input);
 const update=()=>dial.style.setProperty("--angle",((Number(input.value)-Number(input.min))/(Number(input.max)-Number(input.min))*270-135)+"deg");input.addEventListener("input",update);update();
});
const modeReadout=document.createElement("span");modeReadout.className="console-mode-readout";toolsBar.prepend(modeReadout);
setInterval(()=>{const p=pads[selected];modeReadout.textContent=modeOf(p)==="ONE SHOT"?"ONE SHOT":sequenceRepeats(p)?"SEQUENCE · REPEAT":"SEQUENCE · ONCE";},150);

/* Amber 12: integrate screen controls into the bezel. */
lcd.querySelector(".lcd")!.append(toolsBar);

$("#stop").textContent="STOP ALL";

const playbackPanel=document.createElement("section");playbackPanel.className="wave-playback-controls";playbackPanel.style.cssText="position:absolute;top:8px;right:10px;display:flex;gap:5px;z-index:20;width:auto;height:auto;";lcd.querySelector(".lcd")!.append(playbackPanel);
function refreshPlaybackButton(b:HTMLButtonElement,p:Pad){
 const label=b.dataset.action??b.textContent;
 const on=label==="REPEAT"?sequenceRepeats(p):label==="PING PONG"?!!p.pingPong:label==="REVERSE"?p.reverse:false;
 b.classList.toggle("lit",on);
 if(label!=="SEQUENCE")b.setAttribute("aria-pressed",String(on));
}
function changePlayback(label:string){
 checkpoint();const p=pads[selected],legacy=modeOf(p)!=="CYCLE";
 if(modeOf(p)!=="ONE SHOT"||label==="REPEAT")useSequence(p);
 if(label==="REPEAT"){engine.setSequenceRepeat(selected,!sequenceRepeats(p));if(legacy)engine.changed(selected);}
 else if(label==="PING PONG"){p.pingPong=!p.pingPong;if(p.pingPong)p.reverse=false;engine.changed(selected);}
 else if(label==="REVERSE"){p.reverse=!p.reverse;if(p.reverse)p.pingPong=false;engine.changed(selected);}
 render();
}
for(const label of ["PING PONG","REVERSE"]){
 const b=document.createElement("button");b.textContent=label;b.dataset.action=label;b.style.cssText="display:block;position:static;width:auto;height:20px;min-height:0;padding:2px 7px;font: bold 11px monospace;background:#25251e;color:#eab044;border:1px solid #8a692d;";playbackPanel.append(b);
 b.onclick=()=>{if(label==="SEQUENCE")openPadSequence(selected);else changePlayback(label);};
 refreshPlaybackButton(b,pads[selected]);
}
setInterval(()=>{playbackPanel.querySelectorAll("button").forEach(b=>refreshPlaybackButton(b,pads[selected]));},100);

/* Amber 21: dual performance and independent step sequencer */

const fallbackSteps=defaultSequenceSteps();
const lanes=Array.from({length:9},(_,id)=>({
 get steps(){const steps=pads[id].sequenceSteps;if(!steps)return fallbackSteps;return steps.length===64?steps:[...steps,...fallbackSteps.slice(steps.length)];},
 set steps(steps:boolean[]){pads[id].sequenceSteps=steps;},
 get length(){return sequenceLengthOf(pads[id]);},
 set length(value:number){pads[id].sequenceLength=value;},
 marks:[] as {time:number,step:number,duration:number}[]
}));
const seqHeader=document.createElement("div");seqHeader.className="seq-header";
seqHeader.innerHTML='<button>PERFORMANCE</button><button>SEQ-32</button><span class="seq-controls"><button>PLAY</button><button>STOP</button><span> SAMPLE TIME</span></span>';
timeline.prepend(seqHeader);
const [perfButton,seqButton,seqPlay,seqStop]=Array.from(seqHeader.querySelectorAll("button"));
const seqControls=seqHeader.querySelector<HTMLElement>(".seq-controls")!;

const seqGrid=document.createElement("div");seqGrid.className="seq-grid";timeline.append(seqGrid);
const laneButtons:HTMLButtonElement[][]=[];
const chanceButtons:HTMLButtonElement[]=[];
function refreshChance(id:number){
 const value=pads[id].skipChance??0;
 const button=timelineLengths[id].parentElement!.querySelector<HTMLButtonElement>(".lane-probability")!;
 if(button.dataset.chance===String(value))return;
 for(const b of [button,chanceButtons[id]]){
   b.dataset.chance=String(value);
   b.textContent="PB"+value;
   b.title="Pad "+(id+1)+" · PB"+value+" · "+value*25+"% skip";
   b.setAttribute("aria-label",b.title);
   b.classList.toggle("lit",value>0);
 }
}
function cycleChance(id:number){
 pads[id].skipChance=((pads[id].skipChance??0)+1)%4;
 refreshChance(id);
 midiEditor?.changed();
}
function fillLane(id:number,mode:"all"|"clear"){
 const lane=lanes[id];
 lane.steps=lane.steps.map((on,j)=>j<32?mode==="all":on);
 laneButtons[id].forEach((b,j)=>b.classList.toggle("on",lane.steps[j]));
 engine.invalidateSequenceSteps(id);
 midiEditor?.changed();
}

for(let id=0;id<9;id++){
 const lane=lanes[id],row=document.createElement("div");row.className="seq-row";seqGrid.append(row);
 for(let group=0;group<1;group++){const label=document.createElement("span");label.className="seq-row-index";label.textContent="01–32";label.style.gridRow=String(group+1);label.style.gridColumn="1";row.append(label);}
 const buttons:HTMLButtonElement[]=[];laneButtons.push(buttons);
 for(let j=0;j<32;j++){const b=document.createElement("button");b.className="seq-step";b.style.gridRow=String(Math.floor(j/32)+1);b.style.gridColumn=String(j%32+2);if(j%32!==0&&j%8===0)b.classList.add("group-start");b.classList.toggle("on",lane.steps[j]);b.title="Pad "+(id+1)+" step "+(j+1);b.dataset.lane=String(id);b.dataset.step=String(j);b.onclick=(e)=>{if(e.detail===0)paintStep(b,!lane.steps[j]);};row.append(b);buttons.push(b);}
 const all=document.createElement("button");all.className="seq-all";all.textContent="ALL";all.onclick=()=>{fillLane(id,"all");};row.append(all);
 const chance=document.createElement("button");chance.className="seq-rnd";chanceButtons.push(chance);
 chance.onclick=()=>{checkpoint();cycleChance(id);};row.append(chance);refreshChance(id);
 const clr=document.createElement("button");clr.className="seq-clear";clr.textContent="CLR";clr.onclick=()=>{fillLane(id,"clear");};row.append(clr);

}
const sequenceDialog=document.createElement("dialog");sequenceDialog.className="pad-sequence-dialog";machine.append(sequenceDialog);
const sequenceTitle=document.createElement("h3");sequenceDialog.append(sequenceTitle);
const sequenceControls=document.createElement("div");sequenceControls.className="sequence-settings";sequenceControls.innerHTML='<label>SEQUENCE LENGTH <input type="number" min="1" max="32" step="1" value="32" aria-label="Sequence length"></label><button type="button" data-action="REPEAT">REPEAT</button>';
const lengthInput=sequenceControls.querySelector("input")!,sequenceRepeatButton=sequenceControls.querySelector("button")!;
function setPadLength(id:number,value:number){
 const p=pads[id],previous=sequenceLengthOf(p),n=normalizeSequenceLength(value,previous);
 if(n===previous&&modeOf(p)==="CYCLE")return;
 checkpoint();useSequence(p);lanes[id].length=n;
 engine.invalidateSequenceSteps(id);engine.changed(id);render();
 timelineLengths[id].value=String(n);
 if(sequenceDialog.open&&id===selected&&document.activeElement!==lengthInput)lengthInput.value=String(n);
}
lengthInput.onchange=()=>{setPadLength(selected,lengthInput.valueAsNumber);lengthInput.value=String(lanes[selected].length);};
sequenceRepeatButton.onclick=()=>{changePlayback("REPEAT");refreshPlaybackButton(sequenceRepeatButton,pads[selected]);};
const closeSequence=document.createElement("button");closeSequence.textContent="CLOSE";closeSequence.onclick=()=>sequenceDialog.close();sequenceDialog.append(sequenceControls,closeSequence,seqGrid);
seqHeader.remove();seqGrid.hidden=false;
function openPadSequence(id:number){select(id);const p=pads[id];if(modeOf(p)!=="CYCLE"){checkpoint();useSequence(p);engine.changed(id);render();}lengthInput.value=String(lanes[id].length);refreshPlaybackButton(sequenceRepeatButton,p);sequenceTitle.textContent="PAD "+String(id+1).padStart(2,"0")+" — SEQUENCE";Array.from(seqGrid.children).forEach((row,i)=>(row as HTMLElement).hidden=i!==id);if(!sequenceDialog.open)sequenceDialog.showModal();}
engine.sequenceStep=(id,n)=>lanes[id].steps[n%lanes[id].length];
engine.sequenceReset=id=>{lanes[id].marks=[];};
function startSteps(){return engine.play();}
function toggleStepPause(){return engine.status==="paused"?engine.play():engine.pause();}
setInterval(()=>{const now=engine.context?.currentTime??0;lanes.forEach((lane,id)=>{const o=engine.origins.get(id),d=engine.stepDuration(id);const running=engine.status!=="stopped"&&pads[id].armed&&modeOf(pads[id])==="CYCLE"&&o!==undefined&&d>0&&now>=o;const mark=engine.sequenceMarks.get(id)?.filter(m=>m.time<=now).slice(-1)[0];const progress=running&&mark?Math.min(.999999,Math.max(0,(now-mark.time)/mark.duration)):0;const active=running&&mark?mark.index%lane.length:-1;const pos=pads[id].pingPong&&mark?.audible?pingPongPosition(progress):progress;laneButtons[id].forEach((b,j)=>{b.classList.toggle("current",j===active);b.style.setProperty("--progress",j===active?(pos*100)+"%":"0%");b.classList.toggle("outside",j>=lane.length);b.classList.toggle("on",j<lane.length&&lane.steps[j]);});});if(sequenceDialog.open)refreshPlaybackButton(sequenceRepeatButton,pads[selected]);},25);
tc.addEventListener("click",e=>{const rect=tc.getBoundingClientRect();const y=(e.clientY-rect.top)/rect.height*250,x=(e.clientX-rect.left)/rect.width*1400;const id=Math.floor((y-20)/25);if(id<0||id>=9)return;if(x<50||modeOf(pads[id])==="ONE SHOT"){select(id);return;}if(modeOf(pads[id])!=="CYCLE"){useSequence(pads[id]);engine.changed(id);}const step=Math.floor((x-50)/1340*32);if(step<0||step>=lanes[id].length||!pads[id].buffer)return;select(id);checkpoint();paintStep(laneButtons[id][step],!lanes[id].steps[step]);});
function paintStep(b:HTMLButtonElement,value:boolean){const lane=lanes[Number(b.dataset.lane)],j=Number(b.dataset.step);if(!lane||j>=lane.length)return;lane.steps=lane.steps.map((on,i)=>i===j?value:on);b.classList.toggle("on",value);engine.invalidateSequenceSteps(Number(b.dataset.lane));midiEditor?.changed();}
let paintPointer:number|null=null,paintValue=false;
seqGrid.addEventListener("pointerdown",e=>{const b=(e.target as HTMLElement).closest<HTMLButtonElement>(".seq-step");if(!b||e.button!==0)return;e.preventDefault();paintPointer=e.pointerId;paintValue=!lanes[Number(b.dataset.lane)].steps[Number(b.dataset.step)];paintStep(b,paintValue);seqGrid.setPointerCapture(e.pointerId);});
seqGrid.addEventListener("pointermove",e=>{if(e.pointerId!==paintPointer)return;const b=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLButtonElement>(".seq-step");if(b&&seqGrid.contains(b))paintStep(b,paintValue);});
for(const event of ["pointerup","pointercancel","lostpointercapture"])seqGrid.addEventListener(event,()=>{paintPointer=null;});

/* Studio host adapter: direct transport calls. Retain the legacy "dm"
   source key for compatibility; independent sample cycles are sample-timed. */
export const gmcHost = {
 registerRecordingSource:(name:string,node:AudioNode)=>{hostRecordingSources.set(name,node);},
 unregisterRecordingSource:(name:string)=>{hostRecordingSources.delete(name);},
 unlock:()=>ready(),
 transport:async(command:"play"|"pause"|"stop")=>{await engine.receiveHostTransport(command);render();},
 setClock:async(source:"internal"|"studio"|"dm")=>{await engine.setClockSource(source==="internal"?"internal":"dm");render();},
 stopAll:async()=>{await engine.stopAndDisarm();render();}
};
const clockPanel=document.createElement("section");
clockPanel.className="midi-clock-panel";
clockPanel.setAttribute("aria-label","Transport source");
clockPanel.innerHTML='<b>TRANSPORT SOURCE</b><button type="button" aria-label="Transport source">INTERNAL</button><small class="gmc-clock-status"></small>';
machine.append(clockPanel);
const clockButton=clockPanel.querySelector("button")!;
const clockStatus=clockPanel.querySelector("small")!;
function refreshClock(){
 const external=engine.clockSource!=="internal";
 clockButton.textContent=external?"SOUND FACTORY STUDIO":"INTERNAL";
 clockButton.classList.toggle("lit",external);
 clockButton.setAttribute("aria-pressed",String(external));
 clockStatus.textContent=external?"STUDIO · "+engine.hostTransport.toUpperCase():engine.status.toUpperCase();
}
clockButton.onclick=()=>safely(async()=>{clockButton.disabled=true;try{await gmcHost.setClock(engine.clockSource==="internal"?"studio":"internal");}finally{refreshClock();clockButton.disabled=false;}});
refreshClock();
setInterval(refreshClock,100);

/* Amber 31: per-pad character. Keep legacy controls mounted but hidden for compatibility. */
const oldDegradation=$(".degradation");oldDegradation.style.display="none";
const characterPanel=document.createElement("section");characterPanel.className="character-panel";
characterPanel.innerHTML='<b>CHARACTER</b><div class="character-medium"></div><div class="character-era"></div><label class="character-fidelity">FIDELITY <input type="range" min="0" max="100" step="1"><output></output></label>';
oldDegradation.after(characterPanel);
const characterReadout=document.createElement("span");characterReadout.className="character-readout";lcd.querySelector(".lcd")!.append(characterReadout);
for(const medium of ["VINYL","TAPE","DIGITAL"] as const){const b=document.createElement("button");b.textContent=medium;characterPanel.querySelector(".character-medium")!.append(b);b.onclick=()=>{checkpoint();pads[selected].character=medium;engine.changed(selected);refreshCharacter();};}
for(const era of ["80s","90s","00s"] as const){const b=document.createElement("button");b.textContent=era;characterPanel.querySelector(".character-era")!.append(b);b.onclick=()=>{checkpoint();pads[selected].characterEra=era;engine.changed(selected);refreshCharacter();};}
const fidelityInput=characterPanel.querySelector("input")!;
fidelityInput.oninput=()=>{pads[selected].fidelity=Number(fidelityInput.value);refreshCharacter();};
fidelityInput.onchange=()=>engine.changed(selected);
function refreshCharacter(){const p=pads[selected],medium=p.character??"DIGITAL",era=p.characterEra??"00s",f=p.fidelity??50;characterReadout.textContent="CHARACTER: "+medium+" • "+era+" • "+f+"%";characterPanel.querySelectorAll("button").forEach(b=>b.classList.toggle("lit",b.textContent===medium||b.textContent===era));if(document.activeElement!==fidelityInput)fidelityInput.value=String(f);characterPanel.querySelector("output")!.textContent=f+"%";}
refreshCharacter();setInterval(refreshCharacter,100);


/* Consistent dismiss controls on all built-in dialogs, including legacy editors.
   Respect cancel handlers (e.g. active WAV export), and never treat a drag
   from the dialog into the backdrop as a click-away. */
function requestDialogClose(dialog:HTMLDialogElement){
 if(!dialog.open)return;
 if(dialog.dispatchEvent(new Event("cancel",{cancelable:true})))dialog.close();
}
document.querySelectorAll<HTMLDialogElement>("dialog").forEach(dialog=>{
 const bar=document.createElement("div");
 bar.className="popup-close-bar";
 const button=document.createElement("button");
 button.type="button";button.className="popup-close";button.textContent="×";
 button.setAttribute("aria-label","Close window");button.title="Close";
 button.onclick=()=>requestDialogClose(dialog);
 bar.append(button);dialog.prepend(bar);
 let backdropDown=false;
 const outside=(e:MouseEvent)=>{const r=dialog.getBoundingClientRect();return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom;};
 dialog.addEventListener("pointerdown",e=>{backdropDown=e.target===dialog&&outside(e);});
 dialog.addEventListener("click",e=>{if(backdropDown&&e.target===dialog&&outside(e))requestDialogClose(dialog);backdropDown=false;});
 dialog.addEventListener("pointercancel",()=>{backdropDown=false;});
 dialog.addEventListener("close",()=>{backdropDown=false;});
});


/* Obsidian sample controls and explicit capture source selection. */
const hostRecordingSources=new Map<string,AudioNode>();
let lastRecordingSource="external";
let configuredSource:{source:string;device:string}|null=null;
let configureOnly=false;
const recordDialog=document.createElement("dialog");
recordDialog.className="record-source-dialog";
recordDialog.innerHTML='<h3>RECORD SAMPLE</h3><label>RECORDING SOURCE <select></select></label><label>INPUT DEVICE <select></select></label><label>INPUT LEVEL <meter min="0" max="1" value="0"></meter></label><p class="record-source-status">Select a source, then connect to check its level.</p><div class="record-source-actions"><button>CHECK INPUT</button><button>START RECORDING</button><button>CANCEL</button></div>';
machine.append(recordDialog);
const [sourceSelect,deviceSelect]=Array.from(recordDialog.querySelectorAll("select"));
const [checkInput,startCapture,cancelCapture]=Array.from(recordDialog.querySelectorAll("button"));
const inputMeter=recordDialog.querySelector("meter")!;
const recordStatus=recordDialog.querySelector("p")!;
let captureTarget=0, previewTap:AudioNode|null=null, previewAnalyser:AnalyserNode|null=null;
function releasePreview(){if(previewTap&&previewAnalyser)previewTap.disconnect(previewAnalyser);previewTap=null;previewAnalyser=null;inputMeter.value=0;}
function openRecordingSource(id:number, configure=false){
 if(recordBusy||audioInput.recording||v2UI?.resampling||v2UI?.exporting)return;
 configureOnly=configure;
 if(!configure&&configuredSource){const chosen=configuredSource; safely(async()=>{recordBusy=true;try{await ready();let tap:AudioNode;if(chosen.source==="external"){if(!audioInput.source||!audioInput.stream?.active)await audioInput.connect(chosen.device);tap=audioInput.source!;}else if(chosen.source==="sampler")tap=engine.output;else {const node=hostRecordingSources.get(chosen.source.slice(5));if(!node||node.context!==engine.context)throw new Error("Selected studio source unavailable");tap=node;}recordPad=id;await audioInput.start(tap);$("#rec").classList.add("recording");message("RECORDING · TAP PAD TO FINISH");}finally{recordBusy=false;}});return;}
 captureTarget=id;startCapture.textContent=configure?"USE SOURCE":"START RECORDING";recordDialog.querySelector("h3")!.textContent=configure?"INPUT SOURCE":"PAD "+String(id+1).padStart(2,"0")+" — RECORD SAMPLE";
 sourceSelect.replaceChildren(new Option("External audio input","external"),new Option("Sampler output / resampling","sampler"));
 for(const name of hostRecordingSources.keys())sourceSelect.add(new Option(name,"host:"+name));
 sourceSelect.value=Array.from(sourceSelect.options).some(o=>o.value===lastRecordingSource)?lastRecordingSource:"external";
 deviceSelect.replaceChildren(new Option("System default",""));
 recordStatus.textContent="Select a source, then check input or start recording.";
 recordDialog.showModal();sourceSelect.onchange?.(new Event("change"));
 navigator.mediaDevices?.enumerateDevices().then(ds=>{if(!recordDialog.open)return;for(const d of ds.filter(d=>d.kind==="audioinput"&&d.deviceId))deviceSelect.add(new Option(d.label||"Audio input "+deviceSelect.options.length,d.deviceId));}).catch(()=>{});
}
sourceSelect.onchange=()=>{releasePreview();deviceSelect.disabled=sourceSelect.value!=="external";};
deviceSelect.onchange=releasePreview;
async function captureSource():Promise<AudioNode>{
 await ready();
 if(sourceSelect.value==="external"){await audioInput.connect(deviceSelect.value);audioInput.monitoring(false);$("#monitor").removeAttribute("checked");$<HTMLInputElement>("#monitor").checked=false;return audioInput.source!;}
 if(sourceSelect.value==="sampler")return engine.output;
 const node=hostRecordingSources.get(sourceSelect.value.slice(5));
 if(!node||node.context!==engine.context)throw new Error("Studio source unavailable or uses a different audio context");
 return node;
}
checkInput.onclick=()=>safely(async()=>{releasePreview();checkInput.disabled=true;startCapture.disabled=true;try{const tap=await captureSource();if(!recordDialog.open)return;previewTap=tap;previewAnalyser=engine.context.createAnalyser();tap.connect(previewAnalyser);recordStatus.textContent="Input connected · monitoring off";}finally{checkInput.disabled=false;startCapture.disabled=false;}});
startCapture.onclick=()=>safely(async()=>{if(recordBusy||audioInput.recording||(!configureOnly&&pads[captureTarget].buffer))return;recordBusy=true;startCapture.disabled=true;checkInput.disabled=true;try{const tap=previewTap??await captureSource();if(!recordDialog.open)return;releasePreview();if(configureOnly){configuredSource={source:sourceSelect.value,device:deviceSelect.value};lastRecordingSource=sourceSelect.value;inputSourceButton.title=sourceSelect.selectedOptions[0].text;inputSourceButton.classList.add("lit");recordDialog.close();message("INPUT SOURCE SELECTED · TAP EMPTY PAD TO RECORD");return;}recordPad=captureTarget;await audioInput.start(tap);lastRecordingSource=sourceSelect.value;$("#rec").classList.add("recording");recordDialog.close();message("RECORDING · TAP PAD TO FINISH");}finally{recordBusy=false;startCapture.disabled=false;checkInput.disabled=false;}});
cancelCapture.onclick=()=>recordDialog.close();
recordDialog.addEventListener("close",releasePreview);
setInterval(()=>{if(!previewAnalyser||!recordDialog.open)return;const data=new Float32Array(previewAnalyser.fftSize);previewAnalyser.getFloatTimeDomainData(data);inputMeter.value=data.reduce((peak,v)=>Math.max(peak,Math.abs(v)),0);},80);
const physicalSampleTools=document.createElement("section");physicalSampleTools.className="physical-sample-tools";
machine.append(physicalSampleTools);
const audition=document.createElement("button");audition.textContent="AUDITION";audition.onclick=()=>safely(async()=>{if(!pads[selected].buffer)return;await ready();await engine.trigger(selected,true);});
const clearSample=document.createElement("button");clearSample.textContent="CLEAR SAMPLE";clearSample.onclick=()=>$("#clear").click();
const oneShotButton=document.createElement("button");
const sequenceButton=document.createElement("button");
oneShotButton.textContent="ONE SHOT";
sequenceButton.textContent="SEQUENCE";
function refreshPadMode(){
  const manual=modeOf(pads[selected])==="ONE SHOT";
  oneShotButton.setAttribute("aria-pressed",String(manual));
  sequenceButton.setAttribute("aria-pressed",String(!manual));
}
function setPadMode(manual:boolean){
  if(recordBusy||audioInput.recording||v2UI.exporting)return;
  const id=selected,p=pads[id];
  if((modeOf(p)==="ONE SHOT")===manual)return;
  checkpoint();
  engine.cancel(id);
  engine.origins.delete(id);
  engine.next.delete(id);
  engine.sequenceMarks.delete(id);
  p.armed=false;
  p.mode=manual?"ONE SHOT":"CYCLE";
  p.loop=!manual;
  render();
}
oneShotButton.onclick=()=>setPadMode(true);
sequenceButton.onclick=()=>setPadMode(false);
refreshPadMode();
physicalSampleTools.append(oneShotButton,sequenceButton,editOpen,$("#front-import"),$("#front-resample"),$("#front-export"),...Array.from(playbackPanel.querySelectorAll("button")),audition,clearSample);
physicalSampleTools.querySelectorAll("button").forEach(b=>b.removeAttribute("style"));
toolsBar.classList.add("sample-tools-readout-only");
setInterval(()=>physicalSampleTools.querySelectorAll<HTMLButtonElement>("[data-action]").forEach(b=>refreshPlaybackButton(b,pads[selected])),100);
document.querySelectorAll<HTMLElement>("[data-trigger]").forEach(el=>{
 let timer=0,held=false,x=0,y=0;
 const cancel=()=>{window.clearTimeout(timer);};
 el.addEventListener("pointerdown",e=>{held=false;cancel();if(e.button!==0||midiEditor?.timeline.armed||audioInput.recording)return;x=e.clientX;y=e.clientY;timer=window.setTimeout(()=>{const id=Number(el.dataset.trigger);if(!pads[id].buffer)return;held=true;select(id);$("#clear").click();},650);});
 el.addEventListener("pointermove",e=>{if(Math.hypot(e.clientX-x,e.clientY-y)>10)cancel();});
 for(const event of ["pointerup","pointercancel","pointerleave"])el.addEventListener(event,cancel);
 el.addEventListener("click",e=>{if(held){held=false;e.preventDefault();e.stopImmediatePropagation();}},true);
 el.addEventListener("contextmenu",e=>e.preventDefault());
});

/* Explicit geometry on the actual mounted elements, independent of legacy CSS. */
lcd.style.setProperty("width","594px","important");
physicalSampleTools.style.cssText="position:absolute!important;left:844px!important;top:290px!important;width:222px!important;height:194px!important;display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(5,minmax(0,1fr));gap:5px 7px;box-sizing:border-box;z-index:8;";
physicalSampleTools.querySelectorAll("button").forEach(b=>{b.style.cssText="position:static!important;width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;font-size:13px;padding:3px;border-radius:5px;";});
const inputSourceButton=document.createElement("button");inputSourceButton.textContent="INPUT SOURCE";inputSourceButton.onclick=()=>openRecordingSource(selected,true);
const audioMidiButton=nav.querySelector("button")!;
audioMidiButton.textContent="AUDIO / MIDI";
$(".brand").style.height="184px";
nav.innerHTML=`<div class="set-lcd"><small>SAMPLE SET <span></span></small><output></output></div>
<button aria-label="Previous sample set">◀︎</button><button aria-label="Next sample set">▶︎</button>
<button>LOAD SET</button><button>SAVE SET</button>`;
const [previousSet,nextSet,loadSet,saveSet]=nav.querySelectorAll("button");
nav.append(audioMidiButton,inputSourceButton);
nav.style.cssText="position:absolute;left:24px;top:216px!important;width:194px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:58px 31px 36px 34px 34px;gap:7px;";
for(const button of nav.querySelectorAll("button")){
  button.style.cssText="width:100%!important;height:100%!important;min-height:0!important;min-width:0!important;font-size:15px!important;padding:2px!important;";
}
for(const button of [previousSet,nextSet]){
  button.innerHTML='<span style="display:inline-block;width:15px;height:13px;background:#ffc35a;clip-path:polygon(0 0,100% 50%,0 100%)"></span>';
}
previousSet.firstElementChild!.setAttribute("style",nextSet.firstElementChild!.getAttribute("style")+";transform:rotate(180deg)");
audioMidiButton.style.gridColumn=inputSourceButton.style.gridColumn="1/-1";
for(const b of [audioMidiButton,inputSourceButton])b.style.transform="translateY(12px)";
const setLCD=nav.querySelector<HTMLElement>(".set-lcd")!;
setLCD.style.cssText="grid-column:1/-1;background:#060a0b;color:#ffc458;border:3px solid #383d41;border-radius:6px;box-shadow:0 2px 4px #000,inset 0 1px 5px #000;padding:6px 9px;font:16px monospace;text-align:left;";
setLCD.querySelector("small")!.style.cssText="display:flex;justify-content:space-between;font:11px monospace;letter-spacing:1px;color:#dba954;margin-bottom:5px";
const setName=setLCD.querySelector("output")!;
setName.style.cssText="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:inherit;font:inherit";
// Fixed seeds keep factory audio reproducible. Render only the selected bank.
const factorySets=[
  ["Polar Light",38,60,"Ice Shelf|Glacier Air|Blue Fifth|Frost Bells|Prism Keys|Snowfall|Ice Cracks|Cold Strings|Aurora"],
  ["Tape Garden",41,72,"Worn Bass|Reel Flutter|Felt Chord|Music Box|Dusty Rhodes|Vinyl Rain|Splice Clicks|Mellotron|Old Choir"],
  ["Low Orbit",33,80,"Ion Drive|Solar Wind|Docking Bay|Radar Ping|Telemetry|Static Field|Relay Pulse|Star Trail|Deep Space"],
  ["Night Ferry",36,64,"Engine Room|Dark Water|Harbour Horn|Buoy Bell|Wake Lights|Sea Spray|Hull Knock|Fog Bank|Horizon"],
  ["Glasshouse",43,96,"Warm Root|Ventilation|Sun Chord|Glass Drops|Marimba|Leaves|Bamboo|Vines|Light Beams"],
  ["Neon Rain",37,108,"Pulse Bass|Street Wash|Poly Brass|Arcade Bell|Night Arp|Closed Hat|Kick Drum|Snare|City Pad"],
  ["Dust Bowl",40,84,"Round Bass|Dry Wind|Open Fifth|Steel String|Thumb Piano|Seed Shaker|Frame Drum|Rim Tap|Dusk"],
  ["Violet Hour",34,90,"Sub Bloom|Room Tone|Jazz Keys|Celeste|Vibes|Brushes|Soft Kick|Clap|Velvet Pad"],
  ["Iron Works",30,120,"Piston Bass|Steam Vent|Power Grid|Anvil|Steel Rod|Chain Hat|Press Kick|Sheet Metal|Turbine"],
  ["Still Water",45,48,"Lake Bed|Quiet Waves|Bowed Glass|Temple Bowl|Harp|Fine Rain|Water Drops|Reeds|Daybreak"]
] as const;
function renderFactory(bank:number):Pad[]{
  const [,root,bpm,names]=factorySets[bank];
  const rate=24000,beat=60/bpm,size=Math.round(rate*beat*8);
  const rhythmic=bank>=5&&bank<=8;
  const third=[3,4,3,3,4,3,4,3,3,4][bank];
  const scale=[0,7,12,12+third,19,21,24,26];
  const tau=Math.PI*2;
  const hz=(note:number)=>440*2**((root+note-69)/12);
  return names.split("|").map((name,id)=>{
    let seed=(bank+1)*1013+id*173;
    function noise(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2147483648-1;}
    const buffer=new AudioBuffer({length:size,sampleRate:rate,numberOfChannels:2});
    const left=buffer.getChannelData(0),right=buffer.getChannelData(1);
    // Write tails across the loop boundary, including the stereo echoes.
    function note(at:number,length:number,pitch:number,voice:string,gain:number,pan:number){
      const offset=Math.round(at*beat*rate),w=hz(pitch)*tau;
      let low=0,slow=0;
      const ratio=[2.71,2.01,4.2,1.51,3.98,2,2.98,1.005,5.41,2.76][bank];
      for(let i=0;i<length*rate;i++){
        const t=i/rate,x=t/length,n=noise();
        low+=(n-low)*(.035+.012*bank);
        slow+=(low-slow)*.022;
        const phase=w*t+.16*Math.sin(t*4+bank)+(bank===1?.55*Math.sin(t*12):0);
        const swell=Math.sin(Math.PI*x)**2;
        let v=0;
        switch(voice){
          case "air":v=(slow*7+low*.25)*swell*(.72+.25*Math.sin(t*(bank+1)));break;
          case "pad":v=swell*(Math.sin(phase)+.47*Math.sin(phase*1.004)+.22*Math.sin(phase*ratio));break;
          case "bass":v=Math.sin(phase+Math.sin(phase*2)*Math.exp(-5*t))*Math.exp(-3*x);break;
          case "bell":v=(Math.sin(phase)+.55*Math.sin(phase*ratio)*Math.exp(-3*t)+.18*Math.sin(phase*5.04))*Math.exp(-5*x);break;
          case "pluck":v=Math.sin(phase+(1.2+bank*.25)*Math.exp(-12*t)*Math.sin(phase*ratio))*Math.exp(-6*x);break;
          case "hat":v=(n-low)*Math.exp(-8*x);break;
          case "drum":v=(Math.sin(w*t+13*(1-Math.exp(-45*t)))+.35*n*Math.exp(-100*t))*Math.exp(-6*x);break;
          case "snare":v=(n+.4*Math.sin(phase)+.4*Math.sin(phase*ratio))*Math.exp(-5*x);break;
          case "drop":v=Math.sin(phase*(1+.45*x))*Math.exp(-6*x);break;
        }
        v*=gain*Math.min(1,i/32,(length*rate-i)/120);
        const j=(i+offset)%size;
        left[j]+=v*(1-pan);right[j]+=v*(1+pan);
      }
    }
    const bar=8*beat;
    if(id===1||id===0&&!rhythmic||id===8||id===7&&!rhythmic||id===2){
      const chord=id===0?[0]:id===1?[0]:id===2?[0,7,12+third]:id===7?[12,19]:[19,24+third,31];
      for(const [k,pitch] of chord.entries())for(let j=0;j<2;j++)
        note(j*4+k*.34,bar,pitch,id===1?"air":"pad",1,(j?1:-1)*(.12+k*.14));
    }else if(id===0){
      [0,1.5,2.5,4,5,6.5].forEach((a,i)=>note(a,beat*.88,[0,0,7,0,12,third][i],"bass",1,0));
    }else if(id===3||id===4){
      const count=id===3?3:rhythmic?16:8;
      for(let j=0;j<count;j++){
        const pitch=scale[(bank+j*(id===3?3:5))%8]+(id===3?12:0);
        note(j*8/count,id===3?bar*.65:beat*1.6,pitch,id===3?"bell":"pluck",.8+noise()*.2,noise()*.48);
      }
    }else if(id===5){
      const count=rhythmic?16:46;
      for(let j=0;j<count;j++)note(rhythmic?j/2:4+noise()*4,.04+.1*(1+noise()),0,"hat",.65+noise()*.3,noise()*.65);
    }else if(id===6){
      const hits=rhythmic?[0,2,4,bank===7?5.5:6]:[.25,2.75,4.5,6.25,7.75];
      hits.forEach((at,j)=>note(at,rhythmic?.55:.18,rhythmic?0:scale[j]+12,rhythmic||bank===3?"drum":"drop",1,0));
    }else{
      for(const at of [1,3,5,7])for(let n=0;n<(bank===7?3:1);n++)note(at+n*.022/beat,bank===6?.09:.29,19,"snare",1,noise()*.28);
    }
    if([3,4,7,8].includes(id)){
      const delay=Math.round(beat*.75*rate);
      const a=left.slice(),b=right.slice();
      for(let i=0;i<size;i++)for(let tap=1;tap<=4;tap++){
        const j=(i+tap*delay)%size;
        left[j]+=b[i]*.39**tap;right[j]+=a[i]*.39**tap;
      }
    }
    let peak=0;
    for(let i=0;i<size;i++)peak=Math.max(peak,Math.abs(left[i]),Math.abs(right[i]));
    const gain=[.32,.11,.21,.23,.22,.11,.35,.19,.16][id]/Math.max(.0001,peak);
    for(let i=0;i<size;i++){left[i]*=gain;right[i]*=gain;}
    return {...padDefaults,id,name,buffer,start:0,end:1,speed:1,reverse:false,level:.75,play:1,rest:0,armed:false,loop:true,mode:"CYCLE",sequenceRepeat:true,sequenceLength:32,sequenceSteps:Array(32).fill(true)};
  });
}
let factoryIndex=-1;
let currentSet="",setNames:string[]=[],setBusy=false;
function refreshSet(){
  const index=activeIndex(),count=factorySets.length+setNames.length;
  setName.textContent=setName.title=currentSet||"Demo Samples";
  setLCD.querySelector("span")!.textContent=setBusy?"…":(index<0?"–":String(index+1))+" / "+count;
  previousSet.disabled=nextSet.disabled=setBusy;
  loadSet.disabled=saveSet.disabled=setBusy;
}
const setDB=new Promise<IDBDatabase>((resolve,reject)=>{
  const request=indexedDB.open("gmc-9000-sample-sets",1);
  request.onupgradeneeded=()=>request.result.createObjectStore("sets");
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error);
});
async function setStorage<T>(operation:(store:IDBObjectStore)=>IDBRequest<T>,write=false){
  const db=await setDB;
  return new Promise<T>((resolve,reject)=>{
    const tx=db.transaction("sets",write?"readwrite":"readonly");
    const request=operation(tx.objectStore("sets"));
    tx.oncomplete=()=>resolve(request.result);
    tx.onabort=()=>reject(tx.error);
  });
}
refreshSet();
const libraryReady=setStorage(s=>s.getAllKeys()).then(keys=>{
  setNames=keys.map(String);
  refreshSet();
}).catch(()=>{setLCD.title="Browser storage unavailable. Use .gmc files.";});
function setGlobals(){
  return {sr,bits,master:Number($<HTMLInputElement>("#master").value),delayOn,reverbOn,delayAmount,reverbAmount};
}
function setSignature(){
  return JSON.stringify([pads.map(settings),engine.sends,setGlobals(),midiEditor!.store.state,studio]);
}
let lastSignature=setSignature(),lastBuffers=pads.map(p=>p.buffer);
async function setOperation(work:()=>Promise<void>){
  if(setBusy)return;
  setBusy=true;
  refreshSet();
  try{await libraryReady;await work();}
  catch(error){alert("Sample set: "+String(error));}
  finally{setBusy=false;refreshSet();}
}
async function rememberSet(name:string,data:unknown){
  try{
    await setStorage(s=>s.put(data,name),true);
    if(!setNames.includes(name))setNames.push(name);
    setNames.sort();
  }catch{alert("Could not keep a browser copy. Keep the .gmc file to reload this set.");}
}
function selectSet(name:string,bank=-1){
  factoryIndex=bank;
  currentSet=name;
  lastSignature=setSignature();
  lastBuffers=pads.map(p=>p.buffer);
  refreshSet();
}
saveSet.onclick=()=>setOperation(async()=>{
  const name=prompt("Sample set name",currentSet||"My Sample Set")?.trim();
  if(!name||setNames.includes(name)&&!confirm("Replace the browser copy of “"+name+"”?"))return;
  const sends=engine.sends.slice();
  const data={...await captureProject(midiEditor!.store.state,setGlobals()),sampleSetName:name,sends};
  const link=document.createElement("a");
  link.href=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:"application/octet-stream"}));
  link.download=name.replace(/[\\/:*?"<>|]/g,"-")+".gmc";
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
  selectSet(name);
  await rememberSet(name,data);
});
async function openSet(name:string,data:unknown,bank=-1){
  if(!data||typeof data!=="object")throw Error("Invalid sample set");
  if((setSignature()!==lastSignature||pads.some((p,i)=>p.buffer!==lastBuffers[i]))&&
    !confirm("Load “"+name+"” and discard unsaved changes?"))return false;
  if(bank<0)await midiEditor!.load(data);
  else{
    if(recordBusy||audioInput.recording||v2UI?.resampling||v2UI?.inputOwned)throw Error("Finish recording before switching sets");
    await midiEditor!.stop();
    const next=renderFactory(bank);
    next.forEach((pad,i)=>pads[i]=pad);
    midiEditor!.changed();
  }
  history.length=future.length=0;
  seqRunning=seqPaused=false;
  const sends="sends" in data && Array.isArray(data.sends)?data.sends:[];
  mixer.querySelectorAll<HTMLElement>(".mix-channel").forEach((ch,id)=>{
    const [pan,send,level]=ch.querySelectorAll("input");
    const value=sends[id];
    engine.sends[id]=typeof value==="number"&&value>=0&&value<=1?value:0;
    level.value=String(pads[id].level);
    for(const [dial,v] of [[pan,pads[id].pan??0],[send,engine.sends[id]]] as const){
      dial.value=String(v);
      dial.parentElement!.style.setProperty("--angle",((v-Number(dial.min))/(Number(dial.max)-Number(dial.min))*270-135)+"deg");
    }
    engine.mix(id);
    laneButtons[id].forEach((button,j)=>button.classList.toggle("on",lanes[id].steps[j]));
    refreshChance(id);
  });
  render();
  selectSet(name,bank);
  return true;
}
const setFile=document.createElement("input");
setFile.type="file";setFile.accept=".gmc,.json";setFile.hidden=true;
nav.append(setFile);
loadSet.onclick=()=>setFile.click();
setFile.onchange=()=>setOperation(async()=>{
  const file=setFile.files?.[0];
  setFile.value="";
  if(!file)return;
  const data=JSON.parse(await file.text());
  const base=(typeof data?.sampleSetName==="string"&&data.sampleSetName.trim())||file.name.replace(/\.(gmc|json)$/i,"");
  let name=base;
  for(let n=2;setNames.includes(name);n++)name=base+" ("+n+")";
  if(await openSet(name,data)&&data.format==="GRIMISS-GMC-9000")await rememberSet(name,data);
});
function activeIndex(){
  if(factoryIndex>=0)return factoryIndex;
  const i=setNames.indexOf(currentSet);
  return i<0?-1:factorySets.length+i;
}
async function chooseSet(index:number){
  if(index===activeIndex())return;
  if(index<factorySets.length)await openSet(factorySets[index][0],{},index);
  else{
    const name=setNames[index-factorySets.length];
    await openSet(name,await setStorage(s=>s.get(name)));
  }
}
function browseSet(delta:number){
  return setOperation(async()=>{
    const i=activeIndex(),count=factorySets.length+setNames.length;
    await chooseSet(((i<0?(delta>0?-1:0):i)+delta+count)%count);
  });
}
previousSet.onclick=()=>browseSet(-1);
nextSet.onclick=()=>browseSet(1);
const libraryDialog=document.createElement("dialog");
libraryDialog.id="sample-library";
libraryDialog.setAttribute("aria-label","Sample sets");
libraryDialog.innerHTML=`<style>
#sample-library :is(main,header,section,footer,article){position:static!important;inset:auto!important;width:auto!important;height:auto!important;min-width:0;transform:none!important}
#sample-library[open]{display:block!important;height:fit-content!important;min-height:0!important;max-height:95dvh!important;overflow:auto!important;width:min(820px,94vw);padding:16px;background:linear-gradient(145deg,#2c3034,#121518);border:2px solid #827253;border-radius:12px;color:#ffca60;font:700 clamp(14px,2.4vh,20px) Hardware,sans-serif}
#sample-library::backdrop{background:#000b}
#sample-library header,#sample-library footer{display:flex;align-items:center;justify-content:space-between;gap:8px}
#sample-library header{letter-spacing:1px;margin-bottom:12px}
#sample-library main{display:grid;grid-template-columns:1fr 1fr;gap:12px}
#sample-library section{min-width:0;background:#090e10;padding:7px;border-radius:6px}
#sample-library b{display:block;color:#17191a;background:linear-gradient(#fff0cc,#c9ad78);border-radius:3px;padding:4px 8px}
#sample-library article{display:grid;gap:4px;max-height:55dvh;overflow-y:auto;margin-top:6px}
#sample-library button{display:flex;align-items:center;gap:8px;min-width:0;padding:4px 10px;height:clamp(28px,5vh,44px);color:#eee;font:inherit;border:1px solid #44494d;border-radius:4px;background:linear-gradient(#353a40,#181c21);cursor:pointer}
#sample-library button span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sample-library small{margin-left:auto;font:12px monospace;color:#eac37c}
#sample-library button:hover,#sample-library button[aria-current=true]{border-color:#ffc355;background:#48371d;color:#ffce71}
#sample-library p{font:15px/1.5 sans-serif;color:#c7c8c9;padding:12px}
#sample-library footer{margin-top:12px;justify-content:flex-end}
</style><header>GMC-9000 &nbsp; / &nbsp; SAMPLE SETS<button aria-label="Close sample sets">×</button></header>
<main><section><b>FACTORY PRESETS</b><article></article></section><section><b>USER SETS</b><article></article></section></main>
<footer><button>LOAD SET</button><button>SAVE SET</button></footer>`;
document.body.append(libraryDialog);
const [exitBank,importBank,saveBank]=libraryDialog.querySelectorAll("button");
exitBank.onclick=()=>libraryDialog.close();
importBank.onclick=()=>{libraryDialog.close();loadSet.click();};
saveBank.onclick=()=>{libraryDialog.close();saveSet.click();};
setLCD.tabIndex=0;
setLCD.style.cursor="pointer";
setLCD.setAttribute("role","button");
setLCD.setAttribute("aria-label","Browse sample sets");
setLCD.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();setLCD.click();}};
setLCD.onclick=async()=>{
  await libraryReady;
  if(setBusy||libraryDialog.open)return;
  const [factory,user]=libraryDialog.querySelectorAll("article");
  factory.replaceChildren();user.replaceChildren();
  function entry(name:string,index:number,detail:string){
    const button=document.createElement("button"),title=document.createElement("span"),info=document.createElement("small");
    title.textContent=name;info.textContent=detail;
    button.title=name;
    button.append(title,info);
    button.setAttribute("aria-current",String(index===activeIndex()));
    button.onclick=()=>{libraryDialog.close();void setOperation(()=>chooseSet(index));};
    (index<factorySets.length?factory:user).append(button);
  }
  factorySets.forEach(([name,,bpm,samples],i)=>{
    entry(name,i,bpm+" BPM");
    factory.lastElementChild!.setAttribute("title",samples.split("|").join(" · "));
  });
  setNames.forEach((name,i)=>entry(name,i+factorySets.length,String(i+1).padStart(2,"0")));
  if(!setNames.length)user.innerHTML="<p>Save your current set or load a .gmc file to add it here.</p>";
  libraryDialog.showModal();
  libraryDialog.querySelector('[aria-current=true]')?.scrollIntoView({block:"nearest"});
};
clockPanel.style.setProperty("top","465px","important");
$(".pedalboard-note").style.setProperty("top","555px","important");
$(".volume").style.setProperty("top","615px","important");
/* Mount display elements explicitly so legacy layout cannot override the front panel. */
const frontDisplay=lcd.querySelector<HTMLElement>(".lcd")!;
frontDisplay.append(modeReadout);
modeReadout.style.cssText="position:absolute!important;left:12px!important;right:auto!important;bottom:9px!important;top:auto!important;text-align:left!important;font-size:11px!important;white-space:nowrap!important;";
const frontWave=frontDisplay.querySelector<HTMLElement>(".wave-area")!;
frontWave.style.cssText="position:absolute!important;left:12px!important;right:12px!important;top:32px!important;bottom:28px!important;height:auto!important;width:auto!important;display:flex!important;";
wave.style.cssText="width:100%!important;height:100%!important;min-width:0!important;display:block!important;";
frontDisplay.querySelector<HTMLElement>("#wave-arrow")?.remove();
$(".volume .knob").style.setProperty("width","96px","important");
$(".volume .knob").style.setProperty("height","96px","important");

// Keep the instrument's control instances and event bindings. Only the canvas
// moves between the main LCD and the full-size editor during a session.
const face=document.createElement("div");
face.className="sample-face";
face.innerHTML=`
<div class="topline"><em>/// &nbsp; GMC-9000</em><span>SAMPLE EDITOR</span></div>
<div class="screen">
 <div><span id="sample-title"></span><small id="sample-character"></small></div>
 <div id="wave-slot" title="Drag upper corners to trim and lower handles to fade"></div>
 <div><span id="sample-mode"></span><span id="sample-state"></span></div>
</div>
<div class="banks">
 <section id="pitch-bank"><b>SAMPLE</b></section>
 <section id="fade-bank"><b>CROSSFADE</b></section>
</div>
<div class="editor-footer"><button id="listen">♫ &nbsp; AUDITION</button><button id="halt" aria-label="Stop audition">■</button><button id="hear" aria-label="Play audition">▶︎</button>
 <div class="times">START <output></output> END <output></output> LENGTH <output></output></div>
</div>`;
editDialog.append(face);
editDialog.setAttribute("aria-label","GMC-9000 Sample Editor");
const waveSlot=$("#wave-slot");
face.append(actionMenu);
face.querySelector(".topline")!.append(editDialog.querySelector(".popup-close")!);
face.querySelector(".editor-footer")!.append($("#close-sample-editor"));
face.querySelector(".banks")!.append(characterPanel);
editorContent.setAttribute("hidden","");
// Absolute sample peak, upstream of the pad mixer. Buffer edits use
// copy-on-write, so undo, pasted pads and exported audio stay consistent.

function samplePeak(buffer:AudioBuffer){
  const cached=peaks.get(buffer);
  if(cached!==undefined)return cached;
  let peak=0;
  for(let c=0;c<buffer.numberOfChannels;c++){
    const data=buffer.getChannelData(c);
    for(let i=0;i<data.length;i++)peak=Math.max(peak,Math.abs(data[i]));
  }
  peaks.set(buffer,peak);
  return peak;
}
$("#pitch-bank").insertAdjacentHTML("beforeend",`<label class="rotary">LEVEL<span class="knob"><i></i><input id="sample-gain" aria-label="Sample level" type="range" min="0" max="100" step=".1"></span><output id="sample-gain-value"></output></label>`);
waveSlot.insertAdjacentHTML("beforeend",`<div class="norm-guide">NORM</div><svg class="fade-envelope" aria-hidden="true" viewBox="0 0 780 66" preserveAspectRatio="none"><polyline fill="none" stroke="#fff0cb" stroke-width="2" vector-effect="non-scaling-stroke"/></svg><div class="peak-line" title="Drag to set sample peak relative to Normalise"><span></span></div>`);
const envelope=waveSlot.querySelector("polyline")!;
const levelKnob=$<HTMLInputElement>("#sample-gain"),peakLine=$(".peak-line");
let pendingLevel:{buffer:AudioBuffer,percent:number}|undefined;
function showLevel(){
  const b=pads[selected].buffer;
  const peak=b?samplePeak(b):0;
  const percent=pendingLevel && pendingLevel.buffer===b?pendingLevel.percent:100*peak/normalPeak;
  levelKnob.disabled=!peak;
  levelKnob.value=String(percent);
  updateKnob(levelKnob.id);
  const label=percent.toFixed(1)+"%";
  $("#sample-gain-value").textContent=label;
  peakLine.style.display=peak?"block":"none";
  envelope.style.display=b?"":"none";
  peakLine.querySelector("span")!.textContent=label;
}
function previewLevel(percent:number){
  const buffer=pads[selected].buffer;
  if(!buffer||!samplePeak(buffer))return;
  // Retain a recoverable signal even at the bottom of the control.
  pendingLevel={buffer,percent:Math.max(.1,Math.min(100,Math.round(percent*10)/10))};
  showLevel();
  drawWave();
}
function applyLevel(){
  const edit=pendingLevel;
  pendingLevel=undefined;
  if(!edit||pads[selected].buffer!==edit.buffer)return;
  const {buffer:b,percent}=edit;
  const target=normalPeak*percent/100,scale=target/samplePeak(b);
  if(Math.abs(scale-1)<1e-6)return;
  const out=new AudioBuffer({length:b.length,numberOfChannels:b.numberOfChannels,sampleRate:b.sampleRate});
  for(let c=0;c<b.numberOfChannels;c++){
    const src=b.getChannelData(c),dst=out.getChannelData(c);
    for(let i=0;i<src.length;i++)dst[i]=src[i]*scale;
  }
  peaks.set(out,target);
  checkpoint();
  pads[selected].buffer=out;
  engine.changed(selected);
  render();
  syncEditor();
}
function cancelLevel(){pendingLevel=undefined;showLevel();drawWave();}
let lineOrigin=0;
peakLine.onpointerdown=e=>{
  if(!e.isPrimary||e.button!==0)return;
  e.preventDefault();
  peakLine.setPointerCapture(e.pointerId);
  const r=peakLine.getBoundingClientRect();
  lineOrigin=e.clientY-r.top-r.height/2;
};
peakLine.onpointermove=e=>{
  if(!peakLine.hasPointerCapture(e.pointerId))return;
  const r=wave.getBoundingClientRect();
  previewLevel((.5-(e.clientY-lineOrigin-r.top)/r.height)/.0045);
};
peakLine.onpointerup=levelKnob.onpointerup=applyLevel;
peakLine.onpointercancel=levelKnob.onpointercancel=cancelLevel;
editDialog.addEventListener("close",cancelLevel);
levelKnob.oninput=()=>previewLevel(Number(levelKnob.value));
levelKnob.onchange=applyLevel;
for(const id of ["sample-gain","tune","speed","stretch","attack","release"]){
  const input=$<HTMLInputElement>("#"+id), label=input.closest("label")!;
  const fade=id==="attack"||id==="release";
  if(fade){
    input.ariaLabel=id==="attack"?"START FADE":"END FADE";
    label.firstChild!.textContent=input.ariaLabel;
  }
  $(fade?"#fade-bank":"#pitch-bank").append(label);
  // Drag up or right for coarse changes, Shift for fine adjustment.
  let origin=0,initial=0;
  input.addEventListener("pointerdown",e=>{
    if(!e.isPrimary || e.button!==0)return;
    e.preventDefault();
    input.focus();
    input.setPointerCapture(e.pointerId);
    origin=e.clientX-e.clientY;
    initial=Number(input.value);
  });
  input.addEventListener("pointermove",e=>{
    if(!input.hasPointerCapture(e.pointerId))return;
    const delta=(e.clientX-e.clientY-origin)/(e.shiftKey?1600:160);
    input.value=String(initial+delta*(Number(input.max)-Number(input.min)));
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  input.addEventListener("input",()=>{syncEditor();drawWave();});
}
// The loop splice duration is separate from the two envelope fades.
cross.firstChild!.textContent="LOOP X-FADE (s) ";
face.querySelector(".topline")!.insertBefore(cross,face.querySelector(".popup-close"));
const actions=Array.from(actionGrid.querySelectorAll("button"));
for(const index of [0,1,3,2,4,5,6,14,9,10,11,12,8,7,13])actionGrid.append(actions[index]);
face.querySelector(".popup-close")!.before(actions[11],actions[12]);
const timeFields=face.querySelectorAll(".times output");
function formatTime(seconds:number){
  const ms=Math.round(seconds*1000);
  return Math.floor(ms/60000)+":"+((ms%60000)/1000).toFixed(3).padStart(6,"0");
}
function syncEditor(){
  showLevel();
  const p=pads[selected],d=p.buffer?.duration??0;
  $("#sample-title").textContent="PAD "+String(selected+1).padStart(2,"0")+" : "+p.name;
  $("#sample-character").textContent=characterReadout.textContent;
  $("#sample-mode").textContent=modeReadout.textContent+(p.reverse?" · REVERSE":"")+(p.pingPong?" · PING PONG":"");
  $("#sample-state").textContent=d?d.toFixed(2)+" SEC · "+(p.armed?"ARMED":"DISARMED"):"EMPTY";
  [p.start*d,p.end*d,(p.end-p.start)*d].forEach((v,i)=>timeFields[i].textContent=formatTime(v));
  for(const [id,value] of [["attack",p.fadeIn??0],["release",p.fadeOut??0]] as const){
    const input=$<HTMLInputElement>("#"+id);
    input.max=String(Math.max(.001,value,Math.round((p.end-p.start)*d*(p.stretch??1)*500)/1000));
    input.value=String(value);
    updateKnob(id);
    $("#"+id+"-value").textContent=value.toFixed(3)+" s";
  }
  actions[11].disabled=!history.length;
  actions[12].disabled=!future.length;
}
let previewToken=0;
function stopPreview(){
  previewToken++;
  if(engine.context)engine.cancelOwner("sample-editor");
}
$("#halt").onclick=stopPreview;
$("#listen").onclick=$("#hear").onclick=()=>safely(async()=>{
  stopPreview();
  const token=previewToken;
  if(!pads[selected].buffer)return;
  await ready();
  if(token===previewToken && editDialog.open)
    engine.scheduledTrigger(selected,engine.context.currentTime+.005,1,"sample-editor");
});
const editorStyle=document.createElement("style");
editorStyle.textContent=`
#sample-editor-dialog[open]{
  position:fixed!important;inset:0!important;margin:auto!important;padding:0!important;
  width:min(98vw,164dvh)!important;height:min(58.8vw,98.4dvh)!important;
  max-width:none!important;max-height:none!important;overflow:hidden!important;
  transform:none!important;display:block!important;container-type:size;
  background:linear-gradient(145deg,#282d31,#121518 66%);border:3px solid #81765b;border-radius:12px;
  color:#f8e6bb;box-shadow:0 12px 48px #000b;
}
#sample-editor-dialog::backdrop{background:#060809cc}
#sample-editor-dialog>:not(.sample-face){display:none!important}
#sample-editor-dialog .sample-face{
  display:grid;height:100%;padding:1cqw 1.4cqw 1.6cqw;gap:1cqw;
  grid-template-columns: minmax(0,1fr) 25%;grid-template-rows:8fr 46fr 29fr 9fr;
  font:700 1.5cqw Hardware,sans-serif;
  & *{min-width:0;min-height:0;box-sizing:border-box}
  & button{position:static!important;display:block!important;width:auto!important;height:auto!important;min-height:0!important;min-width:0!important;
    padding:.3cqw!important;margin:0!important;font:700 1.36cqw Hardware,sans-serif!important;
    color:#eee;background:linear-gradient(#3a4046,#191d22);border:1px solid #101214;border-radius:.42cqw;
    box-shadow:inset 0 1px #ffffff42,0 .22cqw .36cqw #0009;cursor:pointer}
  & button:hover{filter:brightness(1.25)}
  & button:disabled{opacity:.55}
  & button:active,& button.lit{background:linear-gradient(#ffda69,#eba016);color:#171410}
  & .topline,& .editor-footer,& .screen>div,& .times,& .character-fidelity{display:flex;align-items:center;gap:1cqw}
  & .topline,& .editor-footer{grid-column:1/-1;background:#111519;padding:0 .8cqw;color:#ffc655;font-size:2.4cqw}
  & em{color:#eee;font:bold italic 2.4cqw Arial}
  & .crossfade-setting{margin-left:auto;font-size:1.15cqw;color:#e3ce9f}
  & .crossfade-setting input{width:6.5cqw;background:#080b0c;color:#ffc554;font:1.15cqw monospace;border:1px solid #494741}
  & .topline span{font:bold 2.2cqw Arial,sans-serif}
  & .topline button:not(.popup-close){width:7cqw!important;height:72%!important}
  & .topline .popup-close{width:3.6cqw!important;font-size:2.3cqw!important}
  & .screen{display:grid;grid-template-rows:16% 70% 14%;background:#03090b;border:.85cqw solid #30353b;
    border-radius:.8cqw;box-shadow:0 2px 6px #000,inset 0 0 5px #000;padding:0 1.4cqw;color:#ffc554;font:1.55cqw monospace}
  & .screen>div{justify-content:space-between;white-space:nowrap}
  & #sample-title{overflow:hidden;text-overflow:ellipsis}
  & small,& .screen>div:last-child{font-size:1.16cqw;flex-shrink:0}
  & .norm-guide,& .peak-line{position:absolute;left:4%;right:4%;font:bold 1cqw monospace;line-height:1.55cqw}
  & .norm-guide{top:5%;border-top:1px dashed #fff2c4aa;text-align:right;color:#fff2c4;pointer-events:none;text-shadow:0 1px 3px black}
  & .fade-envelope{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;filter:drop-shadow(0 1px 1px #201403)}
  & .peak-line{transform:translate(-50%,-50%);right:auto;min-width:4cqw;height:2.5cqw;touch-action:none;cursor:ns-resize;color:#ffdc89}
  & .peak-line span{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:0 .45cqw;background:#211b10;border:1px solid;border-radius:.25cqw}
  & #wave-slot{position:relative;height:100%;border-block:1px solid #967f48}
  & canvas{touch-action:none;cursor:ew-resize}
  & section{display:grid;position:static;gap:.55cqw;background:#191d20;border:1px solid #53575a;border-radius:.6cqw;padding:.55cqw;box-shadow:0 2px 5px #000}
  & b{grid-column:1/-1;background:linear-gradient(#fff5d8,#d4bd90);color:#121315;padding:.28cqw .6cqw;border-radius:.3cqw;line-height:2cqw;text-align:left}
  & .banks{display:grid;grid-template-columns:36fr 23fr 41fr;gap:1cqw}
  & .banks section{grid-template-rows:2.6cqw 1fr;grid-auto-flow:column;grid-template-columns:repeat(4,1fr)}
  & #fade-bank{grid-template-columns:repeat(2,1fr)}
  & .rotary{padding-bottom:.5cqw;display:flex;flex-direction:column;align-items:center;justify-content:space-around;font-size:1.35cqw;width:auto;height:auto}
  & .knob{display:block;position:relative;width:5.3cqw;height:5.3cqw;border:.38cqw solid #46494a;border-radius:50%;background:linear-gradient(#363a3c,#0b0d0f);box-shadow:0 .3cqw .6cqw black,inset 0 1px 2px #999;transform:none}
  & .knob i:after{display:none}
  & .knob i{position:absolute;inset:0;transform:rotate(var(--angle));background:linear-gradient(#ffc54c,#ffc54c) center top/6% 44% no-repeat}
  & .knob input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:ew-resize;touch-action:none}
  & .knob:focus-within{outline:1px solid #ffc554}
  & output{font:1.1cqw monospace;color:#ffe4a8}
  & .banks .character-panel{grid-template-columns:1fr;grid-template-rows:2.6cqw repeat(3,1fr)}
  & .character-panel>div,& .sample-action-grid{display:grid;gap:.55cqw;grid-template-columns:repeat(3,1fr)}
  & .character-fidelity{font-size:1.1cqw}
  & .character-fidelity input{flex:1;accent-color:#ffc343}
  & .sample-actions{grid-column:2;grid-row:2/4;grid-template-rows:2.6cqw 1fr;gap:1cqw}
  & .sample-action-grid{grid-template-columns:repeat(2,1fr);grid-template-rows:repeat(7,1fr)}
  & .sample-action-grid button:last-child{grid-column:1/-1;background:linear-gradient(#864e45,#4c2626)}
  & .editor-footer{background:none;gap:.8cqw}
  & .editor-footer button{height:92%!important;flex:1;font-size:1.6cqw!important}
  & #listen{flex:2.8}
  & #hear{color:#ffc142}
  & #close-sample-editor{flex:3;margin-left:4cqw!important}
  & .times{flex:9;justify-content:space-around;font-size:1.18cqw;color:#eedcb2}
  & .times output{padding:.5cqw;background:#080b0c;color:#ffc554;font-size:1.26cqw}
}`;
document.head.append(editorStyle);

// A manual hit must not start the transport or change the armed lanes.
async function hitPad(id:number,shift:boolean){
  if(modeOf(pads[id])!=="ONE SHOT")return engine.trigger(id,shift);
  if(engine.context.state==="suspended")await engine.context.resume();
  engine.scheduledTrigger(id,engine.context.currentTime+.005,1,"manual");
}
const padStyle=document.createElement("style");
padStyle.textContent=`
.machine > .pad-bed .pad[data-pad]{
  position:relative;background:linear-gradient(145deg,#191c20,#0b0d10);
}
.machine > .pad-bed .pad[data-pad].playing{background:linear-gradient(145deg,#1b3027,#0e1814)}
.machine > .pad-bed .pad[data-pad].recording{background:linear-gradient(145deg,#402221,#1c1012)}
.machine .physical-sample-tools button[aria-pressed=true]:nth-child(-n+2){
  color:#18140d!important;background:linear-gradient(#ffda79,#e9a73b)!important;border-color:#ffc361!important;
}
.machine .pad-bed .pad[data-manual=true] .pad-mode-label{color:#ffce68;font-weight:bold}
`;
document.head.append(padStyle);

const startAll=document.createElement("button");
startAll.id="start-all";
startAll.textContent="START ALL";
stopLabel.before(startAll);
startAll.onclick=()=>safely(async()=>{
  if(startAll.disabled||v2UI.exporting)return;
  startAll.disabled=true;
  try{
    await ready();
    const hostWaiting=engine.clockSource==="dm"&&engine.hostTransport!=="playing";
    const stopped=engine.status==="stopped";
    for(const p of pads){
      if(!p.buffer||modeOf(p)==="ONE SHOT")continue;
      if(!p.armed||!engine.origins.has(p.id)){
        p.armed=true;
        if(!stopped&&!hostWaiting)engine.resetPad(p.id);
      }
    }
    if(!hostWaiting&&engine.status!=="playing")await playTransport();
    render();
  }finally{startAll.disabled=false;}
});
padStyle.textContent+=`
.machine > .transport{gap:8px;display:flex;align-items:center;padding:0}
.machine > .transport #start-all,.machine > .transport #stop,.machine > .transport label:has(#stop){
  width:93px!important;min-width:0!important;height:48px!important;margin:0!important;padding:0!important;
}
.machine > .transport #start-all,.machine > .transport #stop{font:700 15px Hardware,sans-serif!important;}
.machine > .transport #start-all{color:#bce4c5!important;}
`;


// Use the supplied transparent wordmark as a mask so only the reel is yellow.
const reelMark=$(".brand > div");
reelMark.textContent="";
reelMark.setAttribute("role","img");
reelMark.setAttribute("aria-label","Grimiss Ambient");
reelMark.className="reel-mark";
reelMark.style.maskImage="url(data:image/webp;base64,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)";
padStyle.textContent+=`
.machine > .brand .reel-mark{
  width:100%;height:60px;flex:none;mask-size:contain;mask-repeat:no-repeat;mask-position:center;
  background:linear-gradient(to right,#ffca37 32%,#d8dadd 32%);
}
.machine > .brand .reel-mark:before{content:none}
.machine > .brand{align-items:center}
.machine > .brand strong{
  width:94%;text-align:center;letter-spacing:1.55px;position:relative;top:-3px;
}
.machine > .brand > span{
  width:94%;text-align:center;letter-spacing:1.8px;padding-inline:0;text-indent:1.8px;
}

body::after{content:none!important}
.machine{
  border-radius:17px!important;
  box-shadow:inset 0 2px 2px #ffffff30,inset 1px 0 2px #ffffff14,inset -1px -3px 4px #0009,0 8px 24px #0009;
}
.machine > .lcd-case :is(.lcd-name,#lcd-name,.character-readout,.console-mode-readout,#status),
#sample-editor-dialog .sample-face :is(.screen,.screen small,output,.crossfade-setting input){
  font-weight:700!important;text-shadow:0 0 4px #ffb63855;
}
#waveform{filter:drop-shadow(0 0 3px #ffb23180)}
.machine > .console-mixer .mix-channel{
  background:linear-gradient(110deg,#595e64,#50555b 42%,#464b51);color:#f2efe6;border-color:#666b71;
  box-shadow:inset 0 1px #ffffff18,inset 0 -1px #0004;
}
.machine > .console-mixer .mix-channel > b,.machine > .console-mixer .mix-rotaries label{
  color:#f2efe6;text-shadow:0 1px 1px #16181a;font-weight:bold;
}
`;

// Match the visible logo, allowing for its transparent margins and platform font metrics.
void document.fonts.ready.then(() => {
  const model = $(".brand strong");
  const badge = $(".brand > span");
  const width = Math.round(reelMark.offsetWidth * .94);
  for (const line of [model, badge]) {
    line.style.width = "max-content";
    line.style.letterSpacing = "0px";
    const inset = line === badge ? 14 : 0;
    const tracking = (width - inset - line.offsetWidth) / ((line.textContent?.length ?? 2) - 1);
    line.style.width = width + "px";
    line.style.letterSpacing = tracking + "px";
    line.style.textIndent = tracking + "px";
  }
});

