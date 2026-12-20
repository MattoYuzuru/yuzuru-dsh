import numpy as np, wave, os, subprocess, math
SR = 44100
import os
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'sounds')
rng = np.random.default_rng(20261214)

def tline(dur): return np.arange(int(round(dur*SR)))/SR

def fft_filter(x, shape):
    n = len(x)
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1/SR)
    return np.fft.irfft(X * shape(f), n)

def band(x, lo, hi, soft=0.25):
    def shape(f):
        g = 1/(1+np.exp(-(f-max(lo,1))/(max(lo,1)*soft))) * 1/(1+np.exp((f-hi)/(max(hi,1)*soft)))
        return g
    return fft_filter(x, shape)

def lowpass(x, hi, soft=0.3):
    return fft_filter(x, lambda f: 1/(1+np.exp((f-hi)/(max(hi,1)*soft))))

def highpass(x, lo, soft=0.3):
    return fft_filter(x, lambda f: 1/(1+np.exp(-(f-lo)/(max(lo,1)*soft))))

def place(buf, x, at, gain=1.0, pan=0.0):
    i = int(round(at*SR)); n = len(x)
    if i >= len(buf): return
    if i < 0: x = x[-i:]; i = 0; n = len(x)
    if i+n > len(buf): x = x[:len(buf)-i]; n = len(x)
    if n <= 0: return
    if pan <= 0:
        l = 1.0; r = 1.0 + pan
    else:
        l = 1.0 - pan; r = 1.0
    buf[i:i+n,0] += x*gain*l
    buf[i:i+n,1] += x*gain*r

def env(t, attack=0.005, decay=4.0, release=0.05, dur=None):
    e = (1-np.exp(-t/max(attack,1e-4))) * np.exp(-t*decay)
    if dur is not None:
        e = np.minimum(e, np.clip((dur-t)/max(release,1e-4), 0, 1))
    return e

def cowbell(freq=620.0, dur=0.42, decay=7.0, detune=1.0, bright=1.0):
    t = tline(dur)
    f1 = freq * detune
    f2 = freq * 1.47 * detune
    # metallic pair: band-limited pulse-ish oscillators
    s1 = np.sign(np.sin(2*np.pi*f1*t) + 0.001) * 0.55
    s2 = np.sign(np.sin(2*np.pi*f2*t) + 0.001) * 0.45
    s1 = band(s1, f1*0.8, f1*3.6, 0.35)
    s2 = band(s2, f2*0.75, f2*3.0, 0.35)
    base = s1 + 0.8*s2
    # inharmonic clank partials
    for k, a in [(2.37,0.25),(3.16,0.18),(4.72,0.10)]:
        base += a*np.sin(2*np.pi*f1*k*t + 0.6)*np.exp(-t*(decay+6))
    base = band(base, 440, 3600*bright, 0.3)
    e = env(t, 0.001, decay, 0.04, dur)
    return np.tanh(base*e*1.4)/1.2

def rim(t0gain=1.0):
    t = tline(0.075)
    n = rng.normal(0,1,len(t))
    x = band(n, 1300, 3800, 0.25) * np.exp(-t*75) * 0.7
    x += np.sin(2*np.pi*460*t)*np.exp(-t*70)*0.25
    return x*t0gain

def hat(decay=55):
    t = tline(0.11)
    n = rng.normal(0,1,len(t))
    return highpass(n, 5500, 0.3) * np.exp(-t*decay) * 0.42

def kick():
    t = tline(0.32)
    f = 46 + 80*np.exp(-t*24)
    phase = 2*np.pi*np.cumsum(f)/SR
    x = np.sin(phase) * (1-np.exp(-t*300)) * np.exp(-t*15)
    return lowpass(x, 180, 0.35)

def keys(freq, dur=1.3, detune=0.0025, attack=0.045, decay=1.6, trem=0.0):
    t = tline(dur)
    x = np.zeros_like(t)
    for d, amp in [(1,0.8),(1+detune,0.5),(1-detune,0.45),(2,0.16),(3,0.07)]:
        ph = 2*np.pi*freq*d*t + 0.3*np.sin(2*np.pi*0.7*t)*d
        x += amp*np.sin(ph)
    e = (1-np.exp(-t/attack)) * np.exp(-t*decay)
    e *= np.clip((dur-t)/0.12,0,1)
    if trem: e *= 0.85 + 0.15*np.sin(2*np.pi*trem*t)
    return lowpass(x, 2800, 0.35) * e

def pad(freq, dur, gain=1.0):
    t = tline(dur)
    x = sum(a*np.sin(2*np.pi*freq*m*t + p) for m,a,p in [(1,0.5,0.1),(2,0.17,1.0),(3,0.06,2.1)])
    e = np.clip(t/0.35,0,1) * np.clip((dur-t)/0.6,0,1)
    x *= e * (0.85 + 0.15*np.sin(2*np.pi*0.33*t))
    return lowpass(x, 1400, 0.4) * gain

def vinyl(dur, level=0.015):
    t = tline(dur)
    n = rng.normal(0,1,len(t))
    hiss = band(n, 1200, 5200, 0.45) * level
    # sparse pops
    pops = np.zeros_like(t)
    for _ in range(int(dur*18)):
        i = rng.integers(0, len(t)-30)
        pops[i:i+8] += rng.normal(0,1,8)*np.exp(-np.arange(8)/2.0)*0.23
    pops = band(pops, 800, 6500, 0.4)
    return hiss + pops

def reverb(x, decay=2.1, mix=0.18):
    n = int(0.9*SR)
    t = np.arange(n)/SR
    ir = rng.normal(0,1,n) * np.exp(-t*decay)
    ir = lowpass(ir, 3000, 0.4)
    ir[:200] *= np.linspace(0,1,200)
    size = len(x)+n-1
    N = 1 << (size-1).bit_length()
    y = np.fft.irfft(np.fft.rfft(x, N)*np.fft.rfft(ir, N), N)[:len(x)]
    y /= (np.max(np.abs(y))+1e-9)
    return x + y*np.max(np.abs(x))*mix*2.2

def wow(x, depth_ms=3.0, rate=0.55, phase=0.0):
    N = len(x); t = np.arange(N)/SR
    idx = np.arange(N) + (depth_ms/1000*SR)*np.sin(2*np.pi*rate*t + phase)
    idx = np.clip(idx, 0, N-1)
    return np.interp(idx, np.arange(N), x)

def finalize(buf, dur, name, wow_ms=2.0, stop=False):
    n=min(int(round(dur*SR)), len(buf)); buf=buf[:n]
    for ch in range(2): buf[:,ch] = wow(buf[:,ch], wow_ms, 0.48, ch*0.4)
    if stop:
        # subtle record-stop at the tail
        t = np.arange(n)/SR
        k = np.clip((dur - t)/0.35, 0.05, 1.0)
        idx = np.cumsum(k)
        idx = idx/idx[-1]*(n-1)
        original = buf.copy()
        buf = np.column_stack([np.interp(np.linspace(0, n-1, n), np.arange(n), original[:,c]) for c in range(2)])
    # gentle fade in / out
    t = np.arange(n)/SR
    edge = np.clip(t/0.01,0,1)*np.clip((dur-t)/0.18,0,1)
    buf *= edge[:,None]
    buf = np.tanh(buf*1.05)/1.05
    peak = np.max(np.abs(buf))+1e-9
    buf = buf/peak * 0.86
    wav = os.path.join(OUT, name+'.wav')
    with wave.open(wav,'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((buf*32767).astype(np.int16).tobytes())
    mp3 = os.path.join(OUT, name+'.mp3')
    subprocess.run(['ffmpeg','-y','-loglevel','error','-i',wav,'-codec:a','libmp3lame','-b:a','192k',mp3],check=True)
    os.remove(wav)
    print(name, dur, os.path.getsize(mp3))

# A: Velvet Cowbell — slow, dusty cowbell motif with warm keys
dur=2.9; b=np.zeros((int(dur*SR),2))
for at,g in [(0.0,0.42),(0.72,0.3)]: place(b, kick(), at, g)
place(b, vendor:=rim(1.0), 0.40, .34, -0.15); place(b, rim(), 1.13, .28, 0.15)
for at,g in [(0.0,.15),(0.36,.09),(0.72,.13),(1.08,.08)]: place(b, hat(65), at, g, 0.25)
for f in [146.83,174.61,220.0,261.63,329.63]: place(b, keys(f, 1.9, decay=1.9), 0.03, .18, -0.15)
for at,fr,g in [(0.0,620,.93),(0.30,620,.6),(0.60,700,.8),(1.26,620,.68),(1.56,700,.5)]:
    cb=cowbell(fr,0.46,6.5,1.0); place(b, reverb(cb,.17), at, g, -0.05)
    place(b, wow(cb,1.5,.8), at+0.43, g*.26, 0.35)
place(b, vinyl(dur,.018), 0, 1.0)
finalize(b,dur,'velvet-cowbell',2.6)

# B: Purple Stroll — slow psychedelic chord sway, brushed rim, distant cowbell
dur=3.3; b=np.zeros((int(dur*SR),2))
for at,g in [(0.0,.30),(0.83,.24),(1.66,.2)]: place(b, kick(), at, g)
for at,g,p in [(0.42,.24,-.2),(1.25,.22,.2),(2.08,.2,-.15)]: place(b, rim(), at, g, p)
for at,g in [(0.2,.1),(0.62,.07),(1.02,.09),(1.45,.06),(1.86,.08),(2.3,.05)]: place(b, hat(48), at, g, -.25)
for f in [130.81,164.81,196.0,246.94]: place(b, keys(f, 2.7, decay=1.0, attack=.18, trem=.5), .02, .15, .18)
for f in [293.66,349.23,440.0]: place(b, pad(f, 2.5), .15, .12, -.2)
for at,fr,g in [(0.08,700,.62),(0.52,620,.42),(1.50,700,.56),(1.95,620,.36),(2.42,700,.30)]:
    cb=cowbell(fr,0.38,7.2,1.02); place(b, wow(cb,1.2,.55), at, g, .12)
    place(b, cb, at+0.33, g*.18, -.4)
place(b, vinyl(dur,.014),0,1.0)
finalize(b,dur,'purple-stroll',3.2)

# C: Dusty Tag — vinyl crackle + detuned cowbell triplet + tape stop
dur=2.55; b=np.zeros((int(dur*SR),2))
for at,g in [(0.0,.26),(0.62,.18)]: place(b, kick(), at, g)
place(b, vinyl(dur,.03),0,1.35)
for at,fr,g in [(0.16,660,.78),(0.42,660,.56),(0.68,740,.64),(1.25,660,.5)]:
    cb=cowbell(fr,0.32,8.5,1.015); place(b, reverb(wow(cb,1.0,.9),.17), at, g, -.12)
    place(b, cb, at+0.26, g*.20, .4)
for f in [164.81,196.0,246.94,293.66]: place(b, keys(f,1.7,decay=2.4,attack=.07), .0, .12, .12)
for at,g in [(0.42,.16),(1.02,.1)]: place(b, rim(), at, g, .18)
finalize(b,dur,'dusty-tag',3.4,stop=True)

# D: Cloud Cowbell — airy, sparse, slow echo cowbell melody
dur=3.5; b=np.zeros((int(dur*SR),2))
for f in [146.83,220.0,261.63]: place(b, pad(f, 3.1), .1, .16, .15)
for at,g in [(0.05,.18),(0.9,.13),(1.75,.1)]: place(b, kick(), at, g)
for at,g,p in [(0.45,.2,-.2),(1.3,.17,.15),(2.15,.14,-.1)]: place(b, rim(), at, g, p)
for at,g in [(0.18,.12),(0.58,.08),(0.98,.11),(1.38,.07),(1.78,.1),(2.18,.06),(2.58,.08)]: place(b, hat(42), at, g, .25)
for at,fr,g in [(0.0,700,.7),(0.55,620,.5),(1.05,740,.62),(1.82,620,.46),(2.32,700,.36)]:
    cb=cowbell(fr,0.5,5.8,1.0,bright=1.1)
    place(b, reverb(wow(cb,1.0,.45),.18), at, g, -.08)
    place(b, wow(cb,1.3,.6), at+0.27, g*.24, .42)
    place(b, cb, at+0.58, g*.11, -.38)
place(b, vinyl(dur,.012),0,1.0)
finalize(b,dur,'cloud-cowbell',2.4)
