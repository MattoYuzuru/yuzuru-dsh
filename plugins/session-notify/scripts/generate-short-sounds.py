import numpy as np, wave, os, subprocess
SR=44100
import os
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'sounds')
rng=np.random.default_rng(20261215)
def tline(d): return np.arange(int(round(d*SR)))/SR
def fft_f(x, shape):
    n=len(x); X=np.fft.rfft(x); f=np.fft.rfftfreq(n,1/SR); return np.fft.irfft(X*shape(f),n)
def band(x,lo,hi,s=.28):
    return fft_f(x,lambda f: 1/(1+np.exp(-(f-lo)/(lo*s))) * 1/(1+np.exp((f-hi)/(hi*s))))
def lowpass(x,hi,s=.32): return fft_f(x,lambda f: 1/(1+np.exp((f-hi)/(hi*s))))
def highpass(x,lo,s=.32): return fft_f(x,lambda f: 1/(1+np.exp(-(f-lo)/(lo*s))))
def place(buf,x,at,g=1.0,pan=0):
    i=int(round(at*SR)); 
    if i>=len(buf): return
    if i<0: x=x[-i:]; i=0
    if i+len(x)>len(buf): x=x[:len(buf)-i]
    if len(x)==0: return
    l=1.0 if pan<=0 else 1-pan; r=1.0+pan if pan<=0 else 1.0
    buf[i:i+len(x),0]+=x*g*l; buf[i:i+len(x),1]+=x*g*r

def cowbell(freq=640., dur=.38, decay=9.0, bright=1.0, drop=0.985, snap=0.001):
    t=tline(dur)
    # slight downward pitch bend for a metallic bell slap
    bend=1 + (drop-1)*(1-np.exp(-t*22))
    phase1=2*np.pi*np.cumsum(freq*bend)/SR
    phase2=2*np.pi*np.cumsum(freq*1.48*bend)/SR
    s1=np.sign(np.sin(phase1)+.001)*.55
    s2=np.sign(np.sin(phase2)+.001)*.45
    s1=band(s1,freq*.75,freq*3.8,.32)
    s2=band(s2,freq*1.1,freq*3.0,.32)
    base=s1+.9*s2
    for k,a,ph in [(2.38,.26,.2),(3.17,.18,1.3),(4.79,.11,2.0),(6.13,.06,.7)]:
        base+=a*np.sin(2*np.pi*freq*k*t+ph)*np.exp(-t*(decay+8))
    base=band(base,450,3900*bright,.28)
    e=(1-np.exp(-t/snap))*np.exp(-t*decay)
    e*=np.clip((dur-t)/.035,0,1)
    return np.tanh(base*e*1.5)/1.25

def glass(partials=[1,2.02,3.01,4.12,5.7], dur=.52, base=1040., decay=10.):
    t=tline(dur); x=np.zeros_like(t)
    for j,p in enumerate(partials):
        x += (0.55/(j+1)) * np.sin(2*np.pi*base*p*t + 0.37*j) * np.exp(-t*(decay*(1+j*.42)))
    x *= (1-np.exp(-t/.001))
    return x*np.clip((dur-t)/.04,0,1)

def tiny_reverb(x, mix=.12, decay=5.0, dur=.45):
    n=int(dur*SR); t=np.arange(n)/SR
    ir=rng.normal(0,1,n)*np.exp(-t*decay)
    ir=lowpass(ir,4200,.35); ir[:120]*=np.linspace(0,1,120)
    N=1<<(len(x)+n-2).bit_length(); y=np.fft.irfft(np.fft.rfft(x,N)*np.fft.rfft(ir,N),N)[:len(x)]
    y/=np.max(np.abs(y))+1e-9
    return x + y*np.max(np.abs(x))*mix

def dust(dur, level=.012):
    t=tline(dur); n=rng.normal(0,1,len(t)); hiss=band(n,1500,6000,.5)*level
    pops=np.zeros_like(t)
    for _ in range(int(dur*38)):
        i=rng.integers(0,max(1,len(t)-20)); k=rng.integers(6,18); pops[i:i+k]+=rng.normal(0,1,k)*np.exp(-np.arange(k)/2.2)*.55
    return hiss+band(pops,900,7000,.4)*.55

def kick(freq=55):
    t=tline(.16); f=freq+65*np.exp(-t*40); ph=2*np.pi*np.cumsum(f)/SR
    return lowpass(np.sin(ph)*np.exp(-t*24)*(1-np.exp(-t*500)),160,.3)

def rim():
    t=tline(.055); n=rng.normal(0,1,len(t)); return band(n,1500,4200,.25)*np.exp(-t*85)*.5

def finalize(buf,dur,name,wow_ms=0.8):
    n=len(buf); out=np.zeros_like(buf)
    for c in range(2):
        x=buf[:,c]; tt=np.arange(n)/SR
        idx=np.clip(np.arange(n)+(wow_ms/1000*SR)*np.sin(2*np.pi*.7*tt+c*.5),0,n-1)
        out[:,c]=np.interp(idx,np.arange(n),x)
    tt=np.arange(n)/SR
    out*=np.clip(tt/.004,0,1)[:,None]*np.clip((dur-tt)/.12,0,1)[:,None]
    out=np.tanh(out*1.1)/1.1
    out=out/(np.max(np.abs(out))+1e-9)*.9
    wav=os.path.join(OUT,name+'.wav')
    with wave.open(wav,'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((out*32767).astype(np.int16).tobytes())
    mp3=os.path.join(OUT,name+'.mp3')
    subprocess.run(['ffmpeg','-y','-loglevel','error','-i',wav,'-codec:a','libmp3lame','-b:a','192k',mp3],check=True)
    os.remove(wav); print(name, round(dur,3), os.path.getsize(mp3))

# 1. Cracked Bell — single dry-ish cracked cowbell snap, dusty tail, 0.62 s
dur=.64; b=np.zeros((int(dur*SR),2))
place(b,tiny_reverb(cowbell(660,.32,11.5,1.05,.972,.0008),.15,9.0,.32),.02,1.0,-.04)
place(b,cowbell(495,.18,18,1.0,.97,.001),.07,.23,.3)
place(b,kick(62),0,.22)
place(b,dust(dur,.03),0,1.0)
finalize(b,dur,'cracked-bell',.7)

# 2. Pocket Bell — two quick cowbell flicks with a soft pocket beat, 0.78 s
dur=.78; b=np.zeros((int(dur*SR),2))
place(b,tiny_reverb(cowbell(620,.28,12.5,.98,.975,.0008),.13,9.3,.30),.01,1.0,-.12)
place(b,tiny_reverb(cowbell(735,.28,12.0,1.04,.98,.0008),.13,9.0,.28),.19,.66,.22)
place(b,kick(58),.01,.25); place(b,rim(),.19,.16,.1)
place(b,dust(dur,.022),0,1.0)
finalize(b,dur,'pocket-bell',.9)

# 3. Neon Bell — bright metallic glass/cowbell chime, 0.55 s
dur=.56; b=np.zeros((int(dur*SR),2))
hit=cowbell(790,.26,15.5,1.12,.97,.0007)
place(b,tiny_reverb(hit,.13,11,.28),.008,.78,-.08)
place(b,tiny_reverb(glass([1,2.01,3.04,4.17,5.9],.46,1240,10.5),.14,10,.32),.012,.66,.1)
place(b,dust(dur,.015),0,1.0)
finalize(b,dur,'neon-bell',.5)

# 4. Dusty Bell Drop — detuned vinyl cowbell cluster with a tiny low knock, 0.82 s
dur=.84; b=np.zeros((int(dur*SR),2))
for f,at,g,p in [(600,.02,1.0,-.1),(600*.985,.055,.36,.32),(900,.02,.22,.1)]:
    place(b,tiny_reverb(cowbell(f,.31,11.2,.92,.97,.001),.16,8.0,.36),at,g,p)
place(b,kick(52),0,.28); place(b,rim(),.055,.12,-.1)
place(b,dust(dur,.036),0,1.0)
finalize(b,dur,'dusty-bell-drop',1.2)
