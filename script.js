import { initializeApp, getApps, getApp } from "firebase/app";
import { getFirestore, collection, doc, getDoc, setDoc, query, orderBy, limit, onSnapshot } from "firebase/firestore";
import { getAuth, signInWithPopup, signOut, GoogleAuthProvider, onAuthStateChanged } from "firebase/auth";
import firebaseConfigData from "./firebase-applet-config.json";

// ==================================================
// 1. LEADERBOARD MANAGER (Firebase & Sync Engine)
// ==================================================
class LeaderboardManager {
  constructor() {
    this.db = null;
    this.onlineLeaderboard = [];
    this.localLeaderboard = this.loadLocalLeaderboard();
    this.pendingScores = this.loadPendingScores();
    this.updateCallbacks = [];
    this.syncStatusCallback = null;
    
    this.initFirebase();
    this.setupNetworkListeners();
  }

  initFirebase() {
    // Read config from imported JSON (created during firebase setup) or environment variables
    const firebaseConfig = {
      apiKey: firebaseConfigData?.apiKey || import.meta.env.VITE_FIREBASE_API_KEY,
      authDomain: firebaseConfigData?.authDomain || import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: firebaseConfigData?.projectId || import.meta.env.VITE_FIREBASE_PROJECT_ID,
      storageBucket: firebaseConfigData?.storageBucket || import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: firebaseConfigData?.messagingSenderId || import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
      appId: firebaseConfigData?.appId || import.meta.env.VITE_FIREBASE_APP_ID
    };

    const isConfigured = !!(
      firebaseConfig.apiKey &&
      firebaseConfig.projectId &&
      firebaseConfig.appId
    );

    if (isConfigured) {
      try {
        const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
        const dbId = firebaseConfigData?.firestoreDatabaseId;
        this.db = dbId ? getFirestore(app, dbId) : getFirestore(app);
        console.log("Firebase initialized successfully! Live leaderboard is active.");
        this.subscribeToOnlineLeaderboard();
      } catch (err) {
        console.warn("Firebase initialization failed, operating in offline mode:", err);
        this.setSyncStatus("Offline Cache");
      }
    } else {
      console.log("Firebase not configured. Operating in Offline (localStorage) Mode.");
      this.setSyncStatus("Offline");
    }
  }

  // Subscribe to real-time online updates (Top 10)
  subscribeToOnlineLeaderboard() {
    if (!this.db) return;
    try {
      // Tie-breaker: sort by score desc, then older timestamp asc
      const q = query(
        collection(this.db, "leaderboard"),
        orderBy("score", "desc"),
        orderBy("timestamp", "asc"),
        limit(10)
      );

      this.unsubscribe = onSnapshot(q, (snapshot) => {
        const scores = [];
        snapshot.forEach((doc) => {
          scores.push(doc.data());
        });
        this.onlineLeaderboard = scores;
        this.notifyUpdate(this.getLeaderboard());
        this.saveLocalLeaderboardCache(scores); // Keep offline cache updated with live data
        this.setSyncStatus("Live");
      }, (err) => {
        console.warn("Real-time snapshot listening failed:", err);
        this.setSyncStatus("Offline Cache");
      });
    } catch (err) {
      console.warn("Error creating firestore subscription:", err);
      this.setSyncStatus("Offline Cache");
    }
  }

  // Get current active leaderboard (online preferred, fallback to local cache/storage)
  getLeaderboard() {
    if (this.db && this.onlineLeaderboard.length > 0) {
      return this.onlineLeaderboard;
    }
    return this.localLeaderboard;
  }

  // Get Rank for a score
  getRank(score) {
    const list = this.getLeaderboard();
    const index = list.findIndex(item => score >= item.score);
    if (index === -1) {
      return list.length < 10 ? `#${list.length + 1}` : "Top 100";
    }
    return `#${index + 1}`;
  }

  // Submit and update score
  async saveScore(username, score) {
    const timestamp = Date.now();
    const entry = { username, score, timestamp };

    // 1. Instantly write to local storage leaderboard & update best score
    this.updateLocalBestScore(username, score);
    this.saveLocalEntry(entry);

    // 2. Attempt to upload online
    if (this.db && navigator.onLine) {
      try {
        await this.uploadScoreToFirestore(username, score, timestamp);
        this.setSyncStatus("Live");
      } catch (err) {
        console.warn("Online upload failed, queuing score for later:", err);
        this.queuePendingScore(entry);
        this.setSyncStatus("Offline Queue");
      }
    } else {
      if (this.db) {
        console.log("Device offline. Score queued.");
        this.queuePendingScore(entry);
        this.setSyncStatus("Offline Queue");
      }
    }
  }

  // Set score to Firestore, preventing duplicates by keeping highest score
  async uploadScoreToFirestore(username, score, timestamp) {
    const userDocRef = doc(this.db, "leaderboard", username);
    const docSnap = await getDoc(userDocRef);

    if (docSnap.exists()) {
      const existing = docSnap.data();
      if (score > existing.score) {
        // Update only if strictly higher
        await setDoc(userDocRef, { username, score, timestamp }, { merge: true });
        console.log(`Synced: Updated high score for ${username} to ${score}`);
      } else {
        console.log(`Synced: Existing online score (${existing.score}) is higher/equal than new (${score}).`);
      }
    } else {
      // Create new
      await setDoc(userDocRef, { username, score, timestamp });
      console.log(`Synced: Created new pilot record for ${username} with ${score}`);
    }
  }

  // Graceful offline syncing with data conflict resolution
  async syncPendingScores() {
    if (!this.db || !navigator.onLine || this.pendingScores.length === 0) return;

    console.log(`Attempting sync of ${this.pendingScores.length} offline scores...`);
    const pending = [...this.pendingScores];
    this.setSyncStatus("Syncing...");

    for (const item of pending) {
      try {
        await this.uploadScoreToFirestore(item.username, item.score, item.timestamp);
        // Success: remove from pending
        this.pendingScores = this.pendingScores.filter(
          p => !(p.username === item.username && p.score === item.score && p.timestamp === item.timestamp)
        );
        this.savePendingScoresToStorage();
      } catch (err) {
        console.warn(`Sync failed for ${item.username}:`, err);
        this.setSyncStatus("Offline Queue");
        return; // Pause syncing to avoid continuous failure loops
      }
    }
    
    this.setSyncStatus("Live");
    console.log("Sync complete! Offline queue cleared.");
  }

  // Network offline/online listeners
  setupNetworkListeners() {
    window.addEventListener("online", () => this.syncPendingScores());
    // Backup interval sync checks
    setInterval(() => {
      if (navigator.onLine) this.syncPendingScores();
    }, 20000);
  }

  // Cache management helpers
  loadLocalLeaderboard() {
    const raw = localStorage.getItem("flappy_local_leaderboard");
    return raw ? JSON.parse(raw) : [];
  }

  saveLocalLeaderboardCache(scores) {
    localStorage.setItem("flappy_local_leaderboard", JSON.stringify(scores));
    this.localLeaderboard = scores;
  }

  loadPendingScores() {
    const raw = localStorage.getItem("flappy_pending_scores");
    return raw ? JSON.parse(raw) : [];
  }

  queuePendingScore(entry) {
    // Overwrite existing pending score for this user if this new one is higher
    const idx = this.pendingScores.findIndex(p => p.username === entry.username);
    if (idx !== -1) {
      if (entry.score > this.pendingScores[idx].score) {
        this.pendingScores[idx] = entry;
      }
    } else {
      this.pendingScores.push(entry);
    }
    this.savePendingScoresToStorage();
  }

  savePendingScoresToStorage() {
    localStorage.setItem("flappy_pending_scores", JSON.stringify(this.pendingScores));
  }

  // Local Leaderboard fallback write
  saveLocalEntry(entry) {
    const existingIndex = this.localLeaderboard.findIndex(item => item.username === entry.username);
    if (existingIndex !== -1) {
      if (entry.score > this.localLeaderboard[existingIndex].score) {
        this.localLeaderboard[existingIndex] = entry;
      }
    } else {
      this.localLeaderboard.push(entry);
    }

    // Sort descending by score, ascending by timestamp
    this.localLeaderboard.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.timestamp - b.timestamp;
    });

    if (this.localLeaderboard.length > 10) {
      this.localLeaderboard = this.localLeaderboard.slice(0, 10);
    }

    localStorage.setItem("flappy_local_leaderboard", JSON.stringify(this.localLeaderboard));
    this.notifyUpdate(this.getLeaderboard());
  }

  updateLocalBestScore(username, score) {
    const currentBest = this.getLocalBestScore(username);
    if (score > currentBest) {
      localStorage.setItem(`flappy_best_${username}`, score);
    }
  }

  getLocalBestScore(username) {
    const raw = localStorage.getItem(`flappy_best_${username}`);
    return raw ? parseInt(raw, 10) : 0;
  }

  onUpdate(callback) {
    this.updateCallbacks.push(callback);
    callback(this.getLeaderboard());
  }

  notifyUpdate(scores) {
    this.updateCallbacks.forEach(cb => cb(scores));
  }

  onSyncStatusChange(callback) {
    this.syncStatusCallback = callback;
    this.setSyncStatus(this.db ? "Live" : "Offline");
  }

  setSyncStatus(status) {
    if (this.syncStatusCallback) this.syncStatusCallback(status);
  }

  resetLocalCache() {
    localStorage.removeItem("flappy_local_leaderboard");
    this.localLeaderboard = [];
    this.notifyUpdate([]);
  }
}

// ==================================================
// 2. PROCEDURAL SOUND SYNTHESIZER (Web Audio API)
// ==================================================
class AudioSystem {
  constructor() {
    this.ctx = null;
    this.soundEnabled = true;
    this.musicEnabled = true;
    this.bgmTimer = null;
    this.bgmIndex = 0;
    this.tempo = 135; // Beat speed (BPM)
    
    // Custom chiptune synth bass/lead progression loop
    // G major progression: G - Em - C - D
    this.bgmNotes = [
      55, 0, 59, 62, 55, 0, 59, 62, // G Major arp
      52, 0, 55, 59, 52, 0, 55, 59, // E Minor arp
      48, 0, 52, 55, 48, 0, 52, 55, // C Major arp
      50, 0, 54, 57, 50, 0, 54, 57  // D Major arp
    ];
  }

  init() {
    if (this.ctx) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    } catch (e) {
      console.warn("Audio Context unsupported:", e);
    }
  }

  resume() {
    this.init();
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }

  playJump() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    
    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.type = "triangle";
    osc.frequency.setValueAtTime(140, this.ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(500, this.ctx.currentTime + 0.12);

    gain.gain.setValueAtTime(0.12, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 0.12);

    osc.start();
    osc.stop(this.ctx.currentTime + 0.12);
  }

  playPoint() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    
    // High-pitched double beep (arcade ding!)
    const osc1 = this.ctx.createOscillator();
    const gain1 = this.ctx.createGain();
    osc1.connect(gain1);
    gain1.connect(this.ctx.destination);
    osc1.type = "square";
    osc1.frequency.setValueAtTime(523.25, now); // C5 note
    gain1.gain.setValueAtTime(0.05, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
    osc1.start(now);
    osc1.stop(now + 0.08);

    const osc2 = this.ctx.createOscillator();
    const gain2 = this.ctx.createGain();
    osc2.connect(gain2);
    gain2.connect(this.ctx.destination);
    osc2.type = "square";
    osc2.frequency.setValueAtTime(659.25, now + 0.07); // E5 note
    gain2.gain.setValueAtTime(0.05, now + 0.07);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    osc2.start(now + 0.07);
    osc2.stop(now + 0.22);
  }

  playCollision() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(260, now);
    osc.frequency.exponentialRampToValueAtTime(40, now + 0.28);

    gain.gain.setValueAtTime(0.15, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    osc.start();
    osc.stop(now + 0.28);
  }

  playGameOver() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    // Sad retro chime
    const notes = [440.00, 392.00, 349.23, 293.66]; // A4, G4, F4, D4
    const now = this.ctx.currentTime;

    notes.forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.08, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.2);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.2);
    });
  }

  playClick() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.type = "sine";
    osc.frequency.setValueAtTime(480, this.ctx.currentTime);
    osc.frequency.setValueAtTime(240, this.ctx.currentTime + 0.03);

    gain.gain.setValueAtTime(0.08, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 0.04);

    osc.start();
    osc.stop(this.ctx.currentTime + 0.04);
  }

  playAchievement() {
    if (!this.soundEnabled) return;
    this.resume();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.50]; // C5, E5, G5, C6
    
    notes.forEach((f, i) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      
      osc.type = "triangle";
      osc.frequency.setValueAtTime(f, now + i * 0.06);
      gain.gain.setValueAtTime(0.08, now + i * 0.06);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.06 + 0.25);
      
      osc.start(now + i * 0.06);
      osc.stop(now + i * 0.06 + 0.25);
    });
  }

  startMusic() {
    this.resume();
    if (this.bgmTimer) return;

    const stepDuration = 60 / this.tempo / 2; // eighth notes
    
    const playStep = () => {
      if (!this.musicEnabled || !this.soundEnabled) {
        this.bgmIndex = (this.bgmIndex + 1) % this.bgmNotes.length;
        this.bgmTimer = setTimeout(playStep, stepDuration * 1000);
        return;
      }

      const midiNote = this.bgmNotes[this.bgmIndex];
      if (midiNote > 0 && this.ctx) {
        const freq = Math.pow(2, (midiNote - 69) / 12) * 440;
        const osc = this.ctx.createOscillator();
        const filter = this.ctx.createBiquadFilter();
        const gain = this.ctx.createGain();

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.ctx.destination);

        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, this.ctx.currentTime);

        filter.type = "lowpass";
        filter.frequency.setValueAtTime(600, this.ctx.currentTime);
        filter.frequency.exponentialRampToValueAtTime(200, this.ctx.currentTime + stepDuration * 0.85);

        gain.gain.setValueAtTime(0.035, this.ctx.currentTime); // Soft volume
        gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + stepDuration * 0.85);

        osc.start();
        osc.stop(this.ctx.currentTime + stepDuration * 0.85);
      }

      this.bgmIndex = (this.bgmIndex + 1) % this.bgmNotes.length;
      this.bgmTimer = setTimeout(playStep, stepDuration * 1000);
    };

    playStep();
  }

  stopMusic() {
    if (this.bgmTimer) {
      clearTimeout(this.bgmTimer);
      this.bgmTimer = null;
    }
  }
}

// ==================================================
// WEATHER SYSTEM ENGINE (Rain, Snow, Windy Clear Breeze)
// ==================================================
class WeatherSystem {
  constructor(width, height, groundY) {
    this.width = width;
    this.height = height;
    this.groundY = groundY;
    
    this.weatherType = "clear"; // "clear", "snow", "meteors"
    this.manualWeatherType = null; // can be manually set to "clear", "snow", "meteors"
    this.particles = [];
    this.splashes = [];
    this.windProgress = 0;
  }

  setWeatherForTheme(themeMode) {
    if (this.manualWeatherType) {
      this.weatherType = this.manualWeatherType;
    } else {
      // Determine random weather type (completely rain-free, highly realistic sky experience!)
      const rand = Math.random();
      if (themeMode === "day") {
        if (rand < 0.65) {
          this.weatherType = "clear";
        } else {
          this.weatherType = "snow";
        }
      } else if (themeMode === "evening") {
        if (rand < 0.50) {
          this.weatherType = "clear";
        } else if (rand < 0.80) {
          this.weatherType = "snow";
        } else {
          this.weatherType = "meteors";
        }
      } else {
        // Night
        if (rand < 0.40) {
          this.weatherType = "clear";
        } else if (rand < 0.70) {
          this.weatherType = "snow";
        } else {
          this.weatherType = "meteors";
        }
      }
    }

    this.initWeatherParticles();
    this.updateUI();
  }

  setWeatherManually(type) {
    this.manualWeatherType = type; // "clear", "snow", "meteors"
    this.weatherType = type;
    this.initWeatherParticles();
    this.updateUI();
  }

  initWeatherParticles() {
    this.particles = [];
    this.splashes = [];

    let count = 0;
    if (this.weatherType === "snow") {
      count = 50; // nice cozy snow particles
      for (let i = 0; i < count; i++) {
        this.particles.push({
          x: Math.random() * this.width,
          y: Math.random() * this.groundY,
          vy: Math.random() * 0.8 + 0.6, // gentle fall speed
          vx: Math.random() * 0.5 - 0.25, // slight side draft
          radius: Math.random() * 2.2 + 1.2,
          alpha: Math.random() * 0.45 + 0.35,
          angle: Math.random() * Math.PI * 2,
          swingSpeed: Math.random() * 0.02 + 0.015,
          swingRange: Math.random() * 1.2 + 0.8
        });
      }
    } else if (this.weatherType === "meteors") {
      count = 6; // Shooting stars
      for (let i = 0; i < count; i++) {
        this.particles.push({
          x: Math.random() * this.width,
          y: Math.random() * (this.groundY - 180) - 150,
          vy: Math.random() * 5 + 9, // extremely fast and snappy!
          vx: Math.random() * 3 - 9, // diagonal path left-downwards
          length: Math.random() * 20 + 25,
          thickness: Math.random() * 1.5 + 1.2,
          alpha: Math.random() * 0.85 + 0.15,
          speedFactor: Math.random() * 0.4 + 0.8
        });
      }
    } else {
      // Clear: Sparkly breezes & floating embers or atmospheric star dust
      count = 22;
      for (let i = 0; i < count; i++) {
        this.particles.push({
          x: Math.random() * this.width,
          y: Math.random() * (this.groundY - 120),
          vx: Math.random() * 0.5 + 0.4, // float right/left
          vy: Math.random() * 0.3 - 0.15,
          size: Math.random() * 2 + 1,
          alpha: Math.random() * 0.45 + 0.15,
          pulseSpeed: Math.random() * 0.03 + 0.01
        });
      }
    }
  }

  update(speed, isPlaying, dt = 1) {
    const isMoving = isPlaying;
    const speedMultiplier = isMoving ? 1.4 : 0.6;

    if (this.weatherType === "snow") {
      this.particles.forEach(p => {
        p.y += p.vy * speedMultiplier * dt;
        p.angle += p.swingSpeed * dt;
        p.x += (p.vx + Math.sin(p.angle) * p.swingRange) * speedMultiplier * dt;

        // Reset if it hits the ground or goes off screen
        if (p.y >= this.groundY) {
          p.y = -10;
          p.x = Math.random() * this.width;
        }
        if (p.x < -10) p.x = this.width + 10;
        if (p.x > this.width + 10) p.x = -10;
      });

    } else if (this.weatherType === "meteors") {
      this.particles.forEach(p => {
        p.y += p.vy * speedMultiplier * p.speedFactor * dt;
        p.x += p.vx * speedMultiplier * p.speedFactor * dt;

        // Reset if it goes below ground or left side
        if (p.y >= this.groundY || p.x < -50) {
          p.y = -50 - Math.random() * 120;
          p.x = Math.random() * (this.width + 150) + 50;
          p.alpha = Math.random() * 0.85 + 0.15;
        }
      });

    } else {
      // Clear wind lines/star dust/fireflies
      this.particles.forEach(p => {
        p.x += p.vx * speedMultiplier * dt;
        p.y += p.vy * speedMultiplier * dt;
        
        // Pulse alpha gently
        p.alpha += p.pulseSpeed * dt;
        if (p.alpha > 0.85 || p.alpha < 0.1) {
          p.pulseSpeed = -p.pulseSpeed;
        }

        // Wrap around bounds
        if (p.x > this.width + 10) {
          p.x = -10;
          p.y = Math.random() * (this.groundY - 120);
        }
        if (p.y < 0 || p.y > this.groundY - 100) {
          p.y = Math.random() * (this.groundY - 120);
        }
      });
    }
  }

  draw(ctx, themeMode) {
    ctx.save();

    if (this.weatherType === "snow") {
      // Snow Flakes
      let fillStyle = "rgba(255, 255, 255, "; // day white snow
      if (themeMode === "evening") {
        fillStyle = "rgba(254, 215, 170, "; // sunset warm golden snow
      } else if (themeMode === "night") {
        fillStyle = "rgba(224, 242, 254, "; // starry cool light blue-white snow
      }

      this.particles.forEach(p => {
        ctx.fillStyle = fillStyle + p.alpha + ")";
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fill();
      });

    } else if (this.weatherType === "meteors") {
      // Shooting stars/Meteors with beautiful gradient tails
      let strokeColor = "rgba(165, 243, 252, "; // Day: icy light cyan
      let glowColor = "rgba(34, 211, 238, 0.4)";
      if (themeMode === "evening") {
        strokeColor = "rgba(254, 205, 211, "; // Sunset: rose/warm coral
        glowColor = "rgba(244, 63, 94, 0.4)";
      } else if (themeMode === "night") {
        strokeColor = "rgba(192, 132, 252, "; // Night: magical neon purple/indigo
        glowColor = "rgba(139, 92, 246, 0.5)";
      }

      this.particles.forEach(p => {
        ctx.save();
        
        // Linear gradient tail
        const grad = ctx.createLinearGradient(
          p.x, p.y,
          p.x - p.vx * 1.5, p.y - p.vy * 1.5
        );
        grad.addColorStop(0, strokeColor + p.alpha + ")");
        grad.addColorStop(0.3, strokeColor + (p.alpha * 0.4) + ")");
        grad.addColorStop(1, strokeColor + "0)");

        ctx.strokeStyle = grad;
        ctx.lineWidth = p.thickness;
        ctx.shadowBlur = 8;
        ctx.shadowColor = glowColor;
        ctx.lineCap = "round";

        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 1.2, p.y - p.vy * 1.2);
        ctx.stroke();

        // High contrast core star tip
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.thickness * 0.7, 0, Math.PI * 2);
        ctx.fill();

        ctx.restore();
      });

    } else {
      // Draw Clear Atmospheric Sparks/Windlines
      let fillStyle = "rgba(255, 253, 224, "; // day warm gold specs
      if (themeMode === "evening") {
        fillStyle = "rgba(251, 146, 60, "; // evening amber/orange ember sparkles
      } else if (themeMode === "night") {
        fillStyle = "rgba(34, 211, 238, "; // night cyan/electric sparkles
      }

      this.particles.forEach(p => {
        ctx.fillStyle = fillStyle + p.alpha + ")";
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
        
        // Let's draw a tiny cross-sparkle glow for some particles!
        if (p.size > 2.0) {
          ctx.strokeStyle = fillStyle + (p.alpha * 0.4) + ")";
          ctx.lineWidth = 0.5;
          ctx.beginPath();
          ctx.moveTo(p.x - 4, p.y);
          ctx.lineTo(p.x + 4, p.y);
          ctx.moveTo(p.x, p.y - 4);
          ctx.lineTo(p.x, p.y + 4);
          ctx.stroke();
        }
      });

      // Add a couple of sweeping breeze curves across the screen
      ctx.strokeStyle = themeMode === "day" 
        ? "rgba(255, 255, 255, 0.08)" 
        : themeMode === "evening" 
          ? "rgba(251, 146, 60, 0.06)" 
          : "rgba(34, 211, 238, 0.05)";
      ctx.lineWidth = 1.5;
      this.windProgress = (this.windProgress + 0.015) % (Math.PI * 2);
      
      ctx.beginPath();
      for (let x = 0; x < this.width; x += 15) {
        const y = 180 + Math.sin(x * 0.01 + this.windProgress) * 12 + Math.cos(x * 0.005) * 8;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      ctx.beginPath();
      for (let x = 0; x < this.width; x += 15) {
        const y = 380 + Math.cos(x * 0.01 - this.windProgress * 0.8) * 15 + Math.sin(x * 0.005) * 5;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    ctx.restore();
  }

  updateUI() {
    const iconSpan = document.getElementById("active-weather-icon");
    const textSpan = document.getElementById("active-weather-text");
    if (!iconSpan || !textSpan) return;

    if (this.weatherType === "snow") {
      iconSpan.textContent = "❄️";
      textSpan.textContent = "Cosmic Flurry";
    } else if (this.weatherType === "meteors") {
      iconSpan.textContent = "☄️";
      textSpan.textContent = "Meteor Shower";
    } else {
      iconSpan.textContent = "☀️";
      textSpan.textContent = "Clear Breeze";
    }
  }
}

// 3. BACKGROUND SCENE ENGINE (Day/Night, Clouds, stars)
// ==================================================
class BackgroundManager {
  constructor(canvasWidth, canvasHeight) {
    this.width = canvasWidth;
    this.height = canvasHeight;
    this.groundY = 700;
    this.groundOffset = 0;
    this.dayCycleTime = 400; // Default locked in daylight
    this.stars = [];
    this.clouds = [];
    this.themeMode = "day"; // "day", "evening", or "night"
    
    this.weather = new WeatherSystem(canvasWidth, canvasHeight, this.groundY);
    this.initScene();
  }

  setThemeMode(mode) {
    this.themeMode = mode;
    if (mode === "day") {
      this.dayCycleTime = 400; // Locked in daylight
    } else if (mode === "evening") {
      this.dayCycleTime = 950; // Locked in Sunset / Evening
    } else if (mode === "night") {
      this.dayCycleTime = 1400; // Locked in starry night
    }

    if (this.weather) {
      this.weather.setWeatherForTheme(mode);
    }
  }

  initScene() {
    // Generate static starry sky for Night cycle
    for (let i = 0; i < 40; i++) {
      this.stars.push({
        x: Math.random() * this.width,
        y: Math.random() * (this.groundY - 100),
        size: Math.random() * 1.8 + 0.5,
        alpha: Math.random(),
        flickerSpeed: Math.random() * 0.02 + 0.005
      });
    }

    // Generate parallax clouds
    for (let i = 0; i < 5; i++) {
      this.clouds.push({
        x: Math.random() * this.width + i * 120,
        y: 80 + Math.random() * 140,
        width: Math.random() * 40 + 50,
        height: Math.random() * 20 + 20,
        speed: Math.random() * 0.15 + 0.08
      });
    }
  }

  update(speed, isPlaying, dt = 1) {
    if (isPlaying) {
      this.groundOffset = (this.groundOffset + speed * dt) % 24;
    }

    // Update cloud positions
    this.clouds.forEach(cloud => {
      cloud.x -= cloud.speed * (isPlaying ? 1.2 : 0.4) * dt;
      if (cloud.x + cloud.width < 0) {
        cloud.x = this.width + Math.random() * 100;
        cloud.y = 80 + Math.random() * 140;
      }
    });

    // Update starry twinkles
    this.stars.forEach(star => {
      star.alpha += star.flickerSpeed * dt;
      if (star.alpha > 1 || star.alpha < 0.1) {
        star.flickerSpeed = -star.flickerSpeed;
      }
    });

    // Update weather
    if (this.weather) {
      this.weather.update(speed, isPlaying, dt);
    }
  }

  // Get color interpolations for Sky gradients
  getSkyGradients() {
    const cycle = this.dayCycleTime;
    
    // Day Phase - Beautiful light azure blues
    const dayTop = { r: 110, g: 180, b: 245 };
    const dayBottom = { r: 195, g: 225, b: 245 };

    // Sunset Phase / Evening - Sky top light blue, bottom deep electric blue
    const sunsetTop = { r: 135, g: 206, b: 250 }; // user request: light blue sky
    const sunsetBottom = { r: 15, g: 95, b: 175 }; // deep electric sky blue sunset

    // Night Phase - Rich celestial dark navy and deep cyber blue
    const nightTop = { r: 2, g: 12, b: 35 };
    const nightBottom = { r: 5, g: 25, b: 65 };

    // Sunrise Phase - Mystic morning blue-cyan glow
    const sunriseTop = { r: 8, g: 45, b: 110 };
    const sunriseBottom = { r: 147, g: 197, b: 114 };

    let topColor, bottomColor;

    if (cycle < 800) {
      // Steady Day
      topColor = dayTop;
      bottomColor = dayBottom;
    } else if (cycle >= 800 && cycle < 1100) {
      // Interpolating Sunset/Evening
      const ratio = (cycle - 800) / 300;
      topColor = this.lerpColor(dayTop, sunsetTop, ratio);
      bottomColor = this.lerpColor(dayBottom, sunsetBottom, ratio);
    } else if (cycle >= 1100 && cycle < 1700) {
      // Steady Night
      topColor = nightTop;
      bottomColor = nightBottom;
    } else {
      // Interpolating Sunrise
      const ratio = (cycle - 1700) / 300;
      topColor = this.lerpColor(nightTop, sunriseTop, ratio);
      bottomColor = this.lerpColor(nightBottom, dayTop, ratio);
    }

    return {
      top: `rgb(${topColor.r}, ${topColor.g}, ${topColor.b})`,
      bottom: `rgb(${bottomColor.r}, ${bottomColor.g}, ${bottomColor.b})`
    };
  }

  lerpColor(c1, c2, ratio) {
    return {
      r: Math.round(c1.r + (c2.r - c1.r) * ratio),
      g: Math.round(c1.g + (c2.g - c1.g) * ratio),
      b: Math.round(c1.b + (c2.b - c1.b) * ratio)
    };
  }

  isNight() {
    if (this.themeMode === "day") return false;
    if (this.themeMode === "evening") return false;
    if (this.themeMode === "night") return true;
    return this.dayCycleTime >= 1100 && this.dayCycleTime < 1700;
  }

  draw(ctx) {
    // 1. Draw Sky Gradient
    const grads = this.getSkyGradients();
    const skyGradient = ctx.createLinearGradient(0, 0, 0, this.groundY);
    skyGradient.addColorStop(0, grads.top);
    skyGradient.addColorStop(1, grads.bottom);
    ctx.fillStyle = skyGradient;
    ctx.fillRect(0, 0, this.width, this.height);

    // 2. Draw Twinkling Stars (Only during Night transition phases)
    const nightStrength = this.getNightStrength();
    if (nightStrength > 0) {
      ctx.save();
      this.stars.forEach(star => {
        ctx.fillStyle = `rgba(255, 255, 255, ${star.alpha * nightStrength})`;
        ctx.beginPath();
        ctx.arc(star.x, star.y, star.size, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.restore();
    }

    // 3. Draw Celestial Bodies (Sun and Moon)
    this.drawCelestial(ctx);

    // 4. Draw Parallax Clouds (Extremely subtle in Sophisticated Dark)
    ctx.save();
    ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
    this.clouds.forEach(cloud => {
      ctx.beginPath();
      ctx.arc(cloud.x, cloud.y, cloud.height, 0, Math.PI * 2);
      ctx.arc(cloud.x + cloud.width * 0.3, cloud.y - cloud.height * 0.3, cloud.height * 1.2, 0, Math.PI * 2);
      ctx.arc(cloud.x + cloud.width * 0.7, cloud.y, cloud.height * 0.9, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();

    // 5. Draw City Skyline silhouettes
    this.drawSkyline(ctx);

    // 6. Draw Scrolling Ground Base
    this.drawGround(ctx);
  }

  getNightStrength() {
    if (this.themeMode === "day") return 0;
    if (this.themeMode === "evening") return 0.08; // extremely faint twilight stars
    if (this.themeMode === "night") return 1;
    const cycle = this.dayCycleTime;
    if (cycle < 800) return 0;
    if (cycle >= 800 && cycle < 1100) return (cycle - 800) / 300;
    if (cycle >= 1100 && cycle < 1700) return 1;
    if (cycle >= 1700 && cycle < 2000) return 1 - ((cycle - 1700) / 300);
    return 0;
  }

  getGroundColors() {
    const cycle = this.dayCycleTime;
    
    // Day Phase Grass - User specified #93C572 (rgb: 147, 197, 114)
    const dayGrass = { r: 147, g: 197, b: 114 };
    const dayDirt = { r: 91, g: 130, b: 66 };
    
    // Evening Phase Grass - Golden-olive tone
    const eveGrass = { r: 170, g: 180, b: 90 };
    const eveDirt = { r: 105, g: 115, b: 50 };
    
    // Night Phase Grass - Rich dark forest teal-green
    const nightGrass = { r: 40, g: 90, b: 65 };
    const nightDirt = { r: 20, g: 55, b: 40 };

    let grass, dirt;
    
    if (this.themeMode === "day") {
      grass = dayGrass;
      dirt = dayDirt;
    } else if (this.themeMode === "evening") {
      grass = eveGrass;
      dirt = eveDirt;
    } else if (this.themeMode === "night") {
      grass = nightGrass;
      dirt = nightDirt;
    } else {
      // Auto cycle interpolation
      if (cycle < 800) {
        grass = dayGrass;
        dirt = dayDirt;
      } else if (cycle >= 800 && cycle < 1100) {
        const ratio = (cycle - 800) / 300;
        grass = this.lerpColor(dayGrass, eveGrass, ratio);
        dirt = this.lerpColor(dayDirt, eveDirt, ratio);
      } else if (cycle >= 1100 && cycle < 1700) {
        grass = nightGrass;
        dirt = nightDirt;
      } else {
        const ratio = (cycle - 1700) / 300;
        grass = this.lerpColor(nightGrass, dayGrass, ratio);
        dirt = this.lerpColor(nightDirt, dayDirt, ratio);
      }
    }
    
    return {
      grass: `rgb(${grass.r}, ${grass.g}, ${grass.b})`,
      dirt: `rgb(${dirt.r}, ${dirt.g}, ${dirt.b})`
    };
  }

  drawCelestial(ctx) {
    ctx.save();

    if (this.themeMode === "day") {
      // 1. Morning Sun: High in the top-right
      const sunX = this.width - 120;
      const sunY = 120;
      ctx.shadowBlur = 45;
      ctx.shadowColor = "rgba(255, 235, 59, 0.85)";
      ctx.fillStyle = "#ffeb3b";
      ctx.beginPath();
      ctx.arc(sunX, sunY, 28, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.themeMode === "evening") {
      // 2. Evening Sun: Low sunset in the middle-right setting behind mountains
      const sunX = this.width - 180;
      const sunY = this.groundY - 140; // low and beautiful
      
      // Beautiful warm sunset sun gradient
      const sunsetGrad = ctx.createRadialGradient(sunX, sunY, 5, sunX, sunY, 40);
      sunsetGrad.addColorStop(0, "#ffffff");
      sunsetGrad.addColorStop(0.3, "#ffb74d"); // warm orange
      sunsetGrad.addColorStop(1, "#ff5722"); // glowing red-orange
      
      ctx.shadowBlur = 60;
      ctx.shadowColor = "rgba(255, 87, 34, 0.9)";
      ctx.fillStyle = sunsetGrad;
      ctx.beginPath();
      ctx.arc(sunX, sunY, 34, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.themeMode === "night") {
      // 3. Night Moon: High in the top-left
      const moonX = 120;
      const moonY = 110;
      ctx.shadowBlur = 25;
      ctx.shadowColor = "rgba(186, 230, 253, 0.4)";
      ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
      ctx.beginPath();
      ctx.arc(moonX, moonY, 20, 0, Math.PI * 2);
      ctx.fill();

      // Shadow overlay to make it a beautiful realistic crescent moon
      ctx.shadowBlur = 0; // turn off shadow for the overlay cut
      ctx.fillStyle = "#020c24"; // matches our elegant deep space blue night background
      ctx.beginPath();
      ctx.arc(moonX + 6, moonY - 3, 18, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  drawSkyline(ctx) {
    ctx.save();
    // Subtle backdrop outline
    ctx.fillStyle = "rgba(255, 255, 255, 0.03)";
    ctx.beginPath();
    // Simple mountains
    ctx.moveTo(0, this.groundY);
    ctx.lineTo(0, this.groundY - 50);
    ctx.quadraticCurveTo(80, this.groundY - 80, 160, this.groundY - 60);
    ctx.quadraticCurveTo(240, this.groundY - 40, 320, this.groundY - 70);
    ctx.quadraticCurveTo(400, this.groundY - 90, 480, this.groundY - 55);
    ctx.lineTo(480, this.groundY);
    ctx.fill();
    ctx.restore();
  }

  drawGround(ctx) {
    ctx.save();
    
    const colors = this.getGroundColors();

    // 1. Draw solid dirt body below the grass
    const dirtGrad = ctx.createLinearGradient(0, this.groundY, 0, this.height);
    dirtGrad.addColorStop(0, colors.dirt);
    // Add dark shading toward the bottom
    dirtGrad.addColorStop(1, "#0d0b12");
    ctx.fillStyle = dirtGrad;
    ctx.fillRect(0, this.groundY, this.width, this.height - this.groundY);

    // 2. Draw parallax 3D angled markings inside the dirt
    ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
    ctx.lineWidth = 1.5;
    for (let x = -this.groundOffset; x < this.width + 30; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, this.groundY + 12);
      ctx.lineTo(x - 10, this.height);
      ctx.stroke();
    }

    // 3. Draw horizontal texture lines in soil
    ctx.strokeStyle = "rgba(0, 0, 0, 0.15)";
    ctx.lineWidth = 1;
    for (let y = this.groundY + 25; y < this.height; y += 20) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.width, y);
      ctx.stroke();
    }

    // 4. Draw grass top base (12px height strip)
    ctx.fillStyle = colors.grass;
    ctx.fillRect(0, this.groundY, this.width, 12);

    // 5. Draw cute individual scrolling grass blades to create realistic depth!
    ctx.fillStyle = colors.grass;
    const bladeWidth = 10;
    const bladeHeight = 6;
    for (let x = -this.groundOffset; x < this.width + bladeWidth; x += 12) {
      ctx.beginPath();
      ctx.moveTo(x, this.groundY);
      ctx.lineTo(x + bladeWidth / 2, this.groundY - bladeHeight);
      ctx.lineTo(x + bladeWidth, this.groundY);
      ctx.closePath();
      ctx.fill();
    }

    // Highlight line between grass and dirt
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, this.groundY + 12);
    ctx.lineTo(this.width, this.groundY + 12);
    ctx.stroke();

    ctx.restore();
  }
}

// ==================================================
// 4. THE BIRD ENTITY
// ==================================================
class Bird {
  constructor() {
    this.reset();
  }

  reset() {
    this.x = 110;
    this.y = 350;
    this.radius = 17; // Plumper, extra cuddly and cute
    this.velocity = 0;
    this.gravity = 0.42; // Snappy physics base gravity
    this.jumpForce = -7.4; // Responsive jump force
    this.rotation = 0;
    this.wingCycle = 0;
    this.wingSpeed = 0.15;
    this.blinkTimer = 0;
    this.blinkState = 0; // 0 = open, 1 = closed/blinking
    this.blinkDuration = 0;
  }

  jump() {
    this.velocity = this.jumpForce;
    this.wingSpeed = 0.45; // flap intensely on jump!
  }

  update(isPlaying, dt = 1) {
    if (isPlaying) {
      this.velocity += this.gravity * dt;
      // Cap maximum descent speed
      if (this.velocity > 12) this.velocity = 12;
      this.y += this.velocity * dt;

      // Handle bird's pitch rotation based on vertical delta
      if (this.velocity < 0) {
        // Angling up
        this.rotation = Math.max(-0.4, this.rotation - 0.08 * dt);
      } else if (this.velocity > 2) {
        // Plummeting down
        this.rotation = Math.min(1.2, this.rotation + 0.06 * dt);
      }
    } else {
      // Hovering wave animation in Splash
      this.y = 350 + Math.sin(Date.now() * 0.005) * 12;
      this.rotation = Math.sin(Date.now() * 0.003) * 0.1;
    }

    // Flapping cycle slowing back down
    this.wingCycle = (this.wingCycle + this.wingSpeed * dt) % (Math.PI * 2);
    if (this.wingSpeed > 0.15) {
      this.wingSpeed -= 0.015 * dt;
      if (this.wingSpeed < 0.15) this.wingSpeed = 0.15;
    }

    // Dynamic cute blinking state machine
    this.blinkTimer += dt;
    if (this.blinkState === 0) {
      if (this.blinkTimer > 180 && Math.random() < 0.006) {
        this.blinkState = 1;
        this.blinkDuration = 0;
      }
    } else {
      this.blinkDuration += dt;
      if (this.blinkDuration >= 8) { // blink lasts for 8 frames
        this.blinkState = 0;
        this.blinkTimer = 0;
      }
    }
  }

  draw(ctx) {
    ctx.save();
    ctx.translate(this.x, this.y);
    ctx.rotate(this.rotation);

    // Calculate dynamic Squash & Stretch based on vertical velocity
    let scaleX = 1;
    let scaleY = 1;
    if (this.velocity < 0) {
      // Climbing: Stretch vertically
      let stretch = Math.min(0.18, -this.velocity * 0.025);
      scaleX = 1 - stretch;
      scaleY = 1 + stretch;
    } else if (this.velocity > 1.5) {
      // Falling: Squash slightly
      let squash = Math.min(0.14, (this.velocity - 1.5) * 0.015);
      scaleX = 1 + squash;
      scaleY = 1 - squash;
    } else {
      // Gentle breathing idle squash
      let breathe = Math.sin(Date.now() * 0.007) * 0.025;
      scaleX = 1 + breathe;
      scaleY = 1 - breathe;
    }
    ctx.scale(scaleX, scaleY);

    // Soft yellow atmospheric glow around the cute bird
    ctx.shadowBlur = 12;
    ctx.shadowColor = "rgba(254, 240, 138, 0.45)";

    // 1. DRAW TINY ORANGE FEET (Tucked or dangling)
    ctx.fillStyle = "#f97316"; // Bright adorable orange
    ctx.strokeStyle = "#451a03";
    ctx.lineWidth = 1.5;
    
    // Left Foot
    ctx.save();
    ctx.translate(-this.radius * 0.25, this.radius * 0.85);
    let leftFootAngle = this.velocity < 0 ? -0.2 : (Math.sin(Date.now() * 0.005) * 0.1);
    ctx.rotate(leftFootAngle);
    ctx.beginPath();
    ctx.arc(0, 0, 3.5, 0, Math.PI, true);
    ctx.rect(-3.5, 0, 2, 4);
    ctx.rect(0, 0, 2, 4);
    ctx.rect(1.5, 0, 2, 4);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // Right Foot
    ctx.save();
    ctx.translate(this.radius * 0.15, this.radius * 0.85);
    let rightFootAngle = this.velocity < 0 ? 0.2 : (Math.sin(Date.now() * 0.005 + 1.5) * 0.1);
    ctx.rotate(rightFootAngle);
    ctx.beginPath();
    ctx.arc(0, 0, 3.5, 0, Math.PI, true);
    ctx.rect(-3.5, 0, 2, 4);
    ctx.rect(0, 0, 2, 4);
    ctx.rect(1.5, 0, 2, 4);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // 2. DRAW LITTLE COZY TAIL FEATHERS
    ctx.fillStyle = "#fef08a"; // Soft yellow tail
    ctx.beginPath();
    ctx.ellipse(-this.radius * 0.95, this.radius * 0.05, this.radius * 0.45, this.radius * 0.22, 0.25, 0, Math.PI * 2);
    ctx.ellipse(-this.radius * 0.9, -this.radius * 0.18, this.radius * 0.4, this.radius * 0.2, -0.15, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "#451a03"; // warm outline
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.ellipse(-this.radius * 0.95, this.radius * 0.05, this.radius * 0.45, this.radius * 0.22, 0.25, 0, Math.PI * 2);
    ctx.stroke();

    // 3. DRAW WIND-SWAYING TOP HEAD FEATHER TUFT
    ctx.fillStyle = "#fffbeb"; 
    ctx.save();
    ctx.translate(-this.radius * 0.4, -this.radius * 0.8);
    let tuftSway = Math.sin(Date.now() * 0.008) * 0.18;
    ctx.rotate(tuftSway);
    ctx.beginPath();
    ctx.ellipse(0, 0, this.radius * 0.28, this.radius * 0.45, -0.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // 4. MAIN CHUBBY ROUND BODY (Beautiful Creamy Primrose Yellow Gradient)
    const bodyGrad = ctx.createRadialGradient(
      -this.radius * 0.25, -this.radius * 0.25, this.radius * 0.1,
      0, 0, this.radius
    );
    bodyGrad.addColorStop(0, "#fffbeb"); // light highlight top-left
    bodyGrad.addColorStop(0.75, "#fef08a"); // pastel yellow body
    bodyGrad.addColorStop(1, "#facc15"); // warm shading

    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.arc(0, 0, this.radius, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "#451a03"; // deep dark outline
    ctx.lineWidth = 2.0;
    ctx.stroke();

    ctx.shadowBlur = 0; // Clear shadow for interior details

    // 5. PUFFY COTTON CHEST BELLY (Soft White Bib)
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(this.radius * 0.22, this.radius * 0.22, this.radius * 0.65, 0, Math.PI * 2);
    ctx.fill();
    // Soft shadow on the belly
    const bellyShade = ctx.createLinearGradient(0, 0, this.radius * 0.5, this.radius * 0.5);
    bellyShade.addColorStop(0, "rgba(255, 255, 255, 0)");
    bellyShade.addColorStop(1, "rgba(226, 232, 240, 0.65)");
    ctx.fillStyle = bellyShade;
    ctx.fill();

    // 6. CUTE EXPRESSIVE EYE WITH BLINKING
    ctx.save();
    if (this.blinkState === 1) {
      // Closed happy blink line: ^_^
      ctx.strokeStyle = "#451a03";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(this.radius * 0.35, -this.radius * 0.22, this.radius * 0.26, Math.PI * 1.1, Math.PI * 1.9);
      ctx.stroke();
      
      // Adorable eyelashes on the blink
      ctx.beginPath();
      ctx.moveTo(this.radius * 0.15, -this.radius * 0.22);
      ctx.lineTo(this.radius * 0.08, -this.radius * 0.28);
      ctx.moveTo(this.radius * 0.55, -this.radius * 0.22);
      ctx.lineTo(this.radius * 0.62, -this.radius * 0.28);
      ctx.stroke();
    } else {
      // Big Anime Sparkly Eye
      // Eye White
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(this.radius * 0.35, -this.radius * 0.22, this.radius * 0.34, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#451a03";
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Large Pupil/Iris (Deep Indigo Violet Slate)
      ctx.fillStyle = "#1e1b4b";
      ctx.beginPath();
      ctx.arc(this.radius * 0.38, -this.radius * 0.22, this.radius * 0.24, 0, Math.PI * 2);
      ctx.fill();

      // Deep Pupil Center (Pure Black)
      ctx.fillStyle = "#030712";
      ctx.beginPath();
      ctx.arc(this.radius * 0.40, -this.radius * 0.22, this.radius * 0.14, 0, Math.PI * 2);
      ctx.fill();

      // Triple Glistening Light Twinkles
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(this.radius * 0.46, -this.radius * 0.28, 2.2, 0, Math.PI * 2); // major
      ctx.arc(this.radius * 0.30, -this.radius * 0.14, 1.0, 0, Math.PI * 2); // secondary
      ctx.arc(this.radius * 0.44, -this.radius * 0.14, 0.6, 0, Math.PI * 2); // third
      ctx.fill();
    }
    ctx.restore();

    // 7. ROSY BLUSH CHEEKS (Soft Pastel Pink)
    ctx.fillStyle = "rgba(254, 114, 153, 0.75)";
    ctx.beginPath();
    ctx.ellipse(this.radius * 0.25, this.radius * 0.16, this.radius * 0.24, this.radius * 0.16, 0.1, 0, Math.PI * 2);
    ctx.fill();

    // 8. COZY CORAL/PEACH BEAK
    ctx.fillStyle = "#f97316"; 
    ctx.beginPath();
    ctx.moveTo(this.radius * 0.66, -this.radius * 0.06);
    ctx.quadraticCurveTo(this.radius * 1.12, -this.radius * 0.14, this.radius * 1.34, 0.08);
    ctx.quadraticCurveTo(this.radius * 0.94, this.radius * 0.30, this.radius * 0.62, 0.24);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "#451a03";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Tiny sweet smile line under the beak
    ctx.strokeStyle = "#451a03";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(this.radius * 0.55, 0.22, 2.5, 0, Math.PI);
    ctx.stroke();

    // 9. ANIMATED FLUFFY SCALLOPED WINGS
    const flapY = Math.sin(this.wingCycle) * 6;
    ctx.save();
    ctx.translate(-this.radius * 0.38, flapY * 0.25 + 1);
    
    ctx.strokeStyle = "#451a03";
    ctx.lineWidth = 1.8;
    
    // Outer Wing Feathers
    ctx.fillStyle = "#fffbeb";
    ctx.beginPath();
    ctx.ellipse(0, 0, this.radius * 0.54, this.radius * 0.34, -0.25 + (flapY * 0.06), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Inner Wing Accent Feather
    ctx.fillStyle = "#fef08a";
    ctx.beginPath();
    ctx.ellipse(-1, -1, this.radius * 0.40, this.radius * 0.24, -0.25 + (flapY * 0.06), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.restore();

    ctx.restore();
  }
}

// ==================================================
// 5. PIPE MANAGER (Obstacles, Pooling, Golden pipe)
// ==================================================
class Pipe {
  constructor(x, gapY, gapSize, isGolden) {
    this.x = x;
    this.gapY = gapY;
    this.gapSize = gapSize;
    this.width = 72;
    this.passed = false;
    this.isGolden = isGolden;
    this.glowVal = 0;
    this.glowSpeed = 0.05;
  }

  update(speed, dt = 1) {
    this.x -= speed * dt;
    
    // Wave golden aura glow
    if (this.isGolden) {
      this.glowVal += this.glowSpeed * dt;
      if (this.glowVal > 1 || this.glowVal < 0) {
        this.glowSpeed = -this.glowSpeed;
      }
    }
  }

  isOffscreen() {
    return this.x + this.width < 0;
  }

  draw(ctx, groundY) {
    ctx.save();

    // Setup basic colors
    let topColor = "#1f1f24";      // Dark slate/black
    let bottomColor = "#0f0f12";   // Deep rich black
    let lipColor = "rgba(255, 255, 255, 0.25)";  // High-contrast white reflection sheen
    let outlineColor = "#020203";  // Matte black outline

    if (this.isGolden) {
      topColor = "#2d1f05";        // Warm dark golden/amber charcoal
      bottomColor = "#140e02";     // Deep gold-tinted black
      lipColor = "rgba(251, 191, 36, 0.45)"; // Highly radiant amber sheen
      outlineColor = "#78350f";    // Deep amber outline

      // Gorgeous warm gold neon glow aura
      ctx.shadowBlur = 15 + this.glowVal * 10;
      ctx.shadowColor = "#fbbf24";
    }

    const topHeight = this.gapY;
    ctx.strokeStyle = outlineColor;
    ctx.lineWidth = 2.5;

    // 1. TOP CYLINDER (Gradient 3D styling)
    const topCylGrad = ctx.createLinearGradient(this.x, 0, this.x + this.width, 0);
    topCylGrad.addColorStop(0, bottomColor);
    topCylGrad.addColorStop(0.28, this.isGolden ? "#d97706" : "#4b5563"); // 3D cylinder light source reflection
    topCylGrad.addColorStop(0.35, this.isGolden ? "#fef3c7" : "#f4f4f5"); // bright white-gold sheen center
    topCylGrad.addColorStop(0.48, bottomColor);
    topCylGrad.addColorStop(1, "#030304"); // shadow side
    
    ctx.fillStyle = topCylGrad;
    ctx.beginPath();
    ctx.rect(this.x, 0, this.width, topHeight - 24);
    ctx.fill();
    ctx.stroke();

    // 2. TOP LIP (Gradient 3D styling)
    const topLipGrad = ctx.createLinearGradient(this.x - 4, 0, this.x + this.width + 4, 0);
    topLipGrad.addColorStop(0, topColor);
    topLipGrad.addColorStop(0.28, this.isGolden ? "#f59e0b" : "#3f3f46");
    topLipGrad.addColorStop(0.35, this.isGolden ? "#fffbeb" : "#ffffff");
    topLipGrad.addColorStop(0.48, topColor);
    topLipGrad.addColorStop(1, "#030304");

    ctx.fillStyle = topLipGrad;
    ctx.beginPath();
    ctx.rect(this.x - 4, topHeight - 24, this.width + 8, 24);
    ctx.fill();
    ctx.stroke();

    // Additional highlight sheen overlay (white glaze)
    ctx.fillStyle = lipColor;
    ctx.fillRect(this.x + 8, 0, 3, topHeight - 24);
    ctx.fillRect(this.x + 4, topHeight - 22, 4, 20);

    // 3. BOTTOM CYLINDER (Gradient 3D styling)
    const bottomHeight = groundY - (this.gapY + this.gapSize);
    const bottomY = this.gapY + this.gapSize;

    const bottomCylGrad = ctx.createLinearGradient(this.x, bottomY + 24, this.x + this.width, bottomY + 24);
    bottomCylGrad.addColorStop(0, bottomColor);
    bottomCylGrad.addColorStop(0.28, this.isGolden ? "#d97706" : "#4b5563");
    bottomCylGrad.addColorStop(0.35, this.isGolden ? "#fef3c7" : "#f4f4f5");
    bottomCylGrad.addColorStop(0.48, bottomColor);
    bottomCylGrad.addColorStop(1, "#030304");

    ctx.fillStyle = bottomCylGrad;
    ctx.beginPath();
    ctx.rect(this.x, bottomY + 24, this.width, bottomHeight - 24);
    ctx.fill();
    ctx.stroke();

    // 4. BOTTOM LIP (Gradient 3D styling)
    const bottomLipGrad = ctx.createLinearGradient(this.x - 4, bottomY, this.x + this.width + 4, bottomY);
    bottomLipGrad.addColorStop(0, topColor);
    bottomLipGrad.addColorStop(0.28, this.isGolden ? "#f59e0b" : "#3f3f46");
    bottomLipGrad.addColorStop(0.35, this.isGolden ? "#fffbeb" : "#ffffff");
    bottomLipGrad.addColorStop(0.48, topColor);
    bottomLipGrad.addColorStop(1, "#030304");

    ctx.fillStyle = bottomLipGrad;
    ctx.beginPath();
    ctx.rect(this.x - 4, bottomY, this.width + 8, 24);
    ctx.fill();
    ctx.stroke();

    // Additional bottom highlight sheen overlay
    ctx.fillStyle = lipColor;
    ctx.fillRect(this.x + 8, bottomY + 24, 3, bottomHeight - 24);
    ctx.fillRect(this.x + 4, bottomY + 2, 4, 20);

    ctx.restore();
  }
}

class PipeManager {
  constructor(canvasWidth, groundY) {
    this.width = canvasWidth;
    this.groundY = groundY;
    this.pipes = [];
    this.spawnTimer = 0;
    
    // Dynamic difficulty tracking
    this.baseSpeed = 2.8; // Authentic starting speed for a proper arcade experience
    this.speed = this.baseSpeed;
    this.baseGap = 175; // Balanced, realistic starting gap for tight and satisfying fly-throughs
    this.gapSize = this.baseGap;
    this.pipeCount = 0;
  }

  reset() {
    this.pipes = [];
    this.spawnTimer = 0;
    this.speed = this.baseSpeed;
    this.gapSize = this.baseGap;
    this.pipeCount = 0;
  }

  update(score, isPlaying, dt = 1) {
    if (!isPlaying) return;

    // Scale difficulty gradually with passing pipes
    // Limit maximum speed to 4.2 and minimum gap size to 135 for balanced, realistic progression
    this.speed = this.baseSpeed + Math.min(1.4, Math.floor(score / 8) * 0.08);
    this.gapSize = Math.max(135, this.baseGap - Math.floor(score / 5) * 1.5);

    this.spawnTimer += dt;

    // Spawn new pipe (approx every 110 frames initially, scaling down with speed)
    const currentSpawnRate = Math.max(90, 110 - Math.floor(score / 8) * 2);
    if (this.spawnTimer >= currentSpawnRate) {
      this.spawnPipe();
      this.spawnTimer = 0;
    }

    // Update active pipes
    this.pipes.forEach(pipe => pipe.update(this.speed, dt));

    // Garbage collection of offscreen pipes (Pooling)
    this.pipes = this.pipes.filter(pipe => !pipe.isOffscreen());
  }

  spawnPipe() {
    this.pipeCount++;
    
    // Set vertical bounds for gaps so they don't spawn near ground/ceiling margins
    const minHeight = 80;
    const maxHeight = this.groundY - this.gapSize - 80;
    const gapY = minHeight + Math.random() * (maxHeight - minHeight);

    // Golden pipe spawn chance: 15%
    const isGolden = Math.random() < 0.15;

    this.pipes.push(new Pipe(this.width + 10, gapY, this.gapSize, isGolden));
  }

  draw(ctx) {
    this.pipes.forEach(pipe => pipe.draw(ctx, this.groundY));
  }
}

// ==================================================
// 6. PARTICLE PHYSICS ENGINE (Feathers, smoke, stars)
// ==================================================
class Particle {
  constructor(x, y, color, type) {
    this.x = x;
    this.y = y;
    this.color = color;
    this.type = type; // 'smoke', 'feather', 'sparkle'
    this.alpha = 1;
    this.size = Math.random() * 4 + 2;
    
    // Velocity vectors
    if (type === 'smoke') {
      this.vx = -Math.random() * 1.5 - 0.5;
      this.vy = Math.random() * 0.6 - 0.3;
      this.fadeSpeed = 0.025;
    } else if (type === 'feather') {
      this.vx = (Math.random() - 0.5) * 6;
      this.vy = (Math.random() - 0.75) * 6;
      this.fadeSpeed = 0.015;
      this.gravity = 0.12;
    } else { // sparkle
      this.vx = (Math.random() - 0.5) * 4;
      this.vy = (Math.random() - 0.5) * 4;
      this.fadeSpeed = 0.02;
    }
  }

  update(dt = 1) {
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    this.alpha -= this.fadeSpeed * dt;
    
    if (this.gravity) {
      this.vy += this.gravity * dt;
    }
  }

  draw(ctx) {
    ctx.save();
    ctx.fillStyle = this.color;
    ctx.globalAlpha = Math.max(0, this.alpha);
    ctx.beginPath();
    
    if (this.type === 'sparkle') {
      // Draw small diamond star shapes
      ctx.rect(this.x, this.y, this.size, this.size);
    } else {
      ctx.arc(this.x, this.y, this.size, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
  }
}

class ParticleSystem {
  constructor() {
    this.particles = [];
  }

  reset() {
    this.particles = [];
  }

  emitJumpSmoke(x, y) {
    // Beautiful cream and warm white fluffy wing puffs + tiny magic sparkles
    for (let i = 0; i < 3; i++) {
      this.particles.push(new Particle(x - 12, y + 4, "rgba(254, 243, 199, 0.75)", "smoke"));
    }
    // Adorable tiny sparkle star
    if (Math.random() < 0.65) {
      this.particles.push(new Particle(x - 8, y, "rgba(255, 255, 255, 0.9)", "sparkle"));
    }
  }

  emitCollisionBurst(x, y) {
    // Shattering explosion of feathers and debris on hit
    const colors = ["#f59e0b", "#ffe066", "#f97316", "#ef4444", "#ffffff"];
    for (let i = 0; i < 20; i++) {
      const color = colors[Math.floor(Math.random() * colors.length)];
      this.particles.push(new Particle(x, y, color, "feather"));
    }
  }

  emitGoldenSparkles(x, y) {
    // Glinting star-sparkles surrounding golden tube passes
    const colors = ["#fbbf24", "#f59e0b", "#ffffff", "#ffe066"];
    for (let i = 0; i < 15; i++) {
      const color = colors[Math.floor(Math.random() * colors.length)];
      this.particles.push(new Particle(x, y, color, "sparkle"));
    }
  }

  update(dt = 1) {
    this.particles.forEach(p => p.update(dt));
    // Filter dead elements
    this.particles = this.particles.filter(p => p.alpha > 0);
  }

  draw(ctx) {
    this.particles.forEach(p => p.draw(ctx));
  }
}

// ==================================================
// 7. ACHIEVEMENTS ENGINE
// ==================================================
const ACHIEVEMENTS = [
  { id: "first_flight", title: "First Flight", desc: "Pass your 1st obstacle", target: 1 },
  { id: "double_digits", title: "Double Digits", desc: "Reach 10 points in a single flight", target: 10 },
  { id: "pipe_master", title: "Pipe Master", desc: "Reach 25 points. Precision reflexes!", target: 25 },
  { id: "golden_fortune", title: "Golden Fortune", desc: "Pass through a Golden Pipe", target: "golden" },
  { id: "night_owl", title: "Night Owl", desc: "Survive long enough to fly in night sky", target: "night" },
  { id: "arcade_legend", title: "Arcade Legend", desc: "Reach a score of 50. Master Pilot!", target: 50 }
];

class AchievementsEngine {
  constructor(audioSystem) {
    this.audio = audioSystem;
    this.unlocked = this.loadUnlocked();
  }

  loadUnlocked() {
    const raw = localStorage.getItem("flappy_achievements");
    return raw ? JSON.parse(raw) : [];
  }

  unlock(id) {
    if (this.unlocked.includes(id)) return;
    
    this.unlocked.push(id);
    localStorage.setItem("flappy_achievements", JSON.stringify(this.unlocked));
    
    // Audio notification
    this.audio.playAchievement();

    // Trigger HTML Toast slide-in
    const ach = ACHIEVEMENTS.find(a => a.id === id);
    if (ach) {
      this.showToast(ach.title, ach.desc);
    }
  }

  checkScoreMilestone(score) {
    ACHIEVEMENTS.forEach(ach => {
      if (typeof ach.target === "number" && score >= ach.target) {
        this.unlock(ach.id);
      }
    });
  }

  showToast(title, desc) {
    const toast = document.getElementById("toast-achievement");
    const tTitle = document.getElementById("achievement-title");
    const tDesc = document.getElementById("achievement-desc");

    tTitle.textContent = title;
    tDesc.textContent = desc;

    // Slide Toast in
    toast.style.transform = "translateY(0)";
    toast.style.opacity = "1";

    // Slide out after 3.5 seconds
    setTimeout(() => {
      toast.style.transform = "translateY(150px)";
      toast.style.opacity = "0";
    }, 3800);
  }

  resetAchievements() {
    localStorage.removeItem("flappy_achievements");
    this.unlocked = [];
  }
}

// ==================================================
// 8. MAIN SYSTEM RUNTIME
// ==================================================
class Game {
  constructor() {
    this.canvas = document.getElementById("game-canvas");
    this.ctx = this.canvas.getContext("2d");

    // Game Core States
    this.STATES = {
      SPLASH: 0,
      COUNTDOWN: 1,
      PLAYING: 2,
      PAUSED: 3,
      GAMEOVER: 4
    };
    this.currentState = this.STATES.SPLASH;

    // Subsystems
    this.leaderboard = new LeaderboardManager();
    this.audio = new AudioSystem();
    this.bg = new BackgroundManager(this.canvas.width, this.canvas.height);
    this.bird = new Bird();
    this.pipeManager = new PipeManager(this.canvas.width, this.bg.groundY);
    this.particles = new ParticleSystem();
    this.achievements = new AchievementsEngine(this.audio);

    // Gameplay Properties
    this.score = 0;
    this.username = "PILOT_" + Math.floor(Math.random() * 9000 + 1000);
    this.combo = 1;
    this.comboStreak = 0;
    this.countdownTimer = 3;
    this.countdownLastTick = 0;

    this.initDOM();
    this.initEvents();
    this.loadSettings();
    this.initAuth();

    // Start Main Loop at 60 FPS
    this.lastTime = 0;
    this.loop();
  }

  initDOM() {
    // Autofill username from localStorage if previously set
    const savedName = localStorage.getItem("flappy_pilot_username");
    if (savedName) {
      this.username = savedName;
    }
    document.getElementById("username-input").value = this.username;

    // Wire up Leaderboard listings
    this.leaderboard.onUpdate(scores => this.populateLeaderboardUI(scores));
    this.leaderboard.onSyncStatusChange(status => {
      const el = document.getElementById("sync-status");
      if (el) {
        el.textContent = status;
        if (status === "Live") {
          el.className = "text-[8px] text-teal-400 uppercase tracking-widest font-mono";
        } else {
          el.className = "text-[8px] text-amber-500 uppercase tracking-widest font-mono";
        }
      }
    });
  }

  initAuth() {
    const signInBtn = document.getElementById("btn-google-signin");
    const profileInfo = document.getElementById("user-profile-info");
    const avatar = document.getElementById("user-avatar");
    const displayName = document.getElementById("user-display-name");

    // Check if Firebase is configured
    if (getApps().length === 0) {
      console.log("Firebase not configured; hiding Google auth buttons.");
      if (signInBtn) signInBtn.classList.add("hidden");
      if (profileInfo) profileInfo.classList.add("hidden");
      return;
    }

    try {
      const app = getApps()[0];
      this.auth = getAuth(app);
      this.googleProvider = new GoogleAuthProvider();

      // Listen to auth state changes
      onAuthStateChanged(this.auth, (user) => {
        if (user) {
          if (signInBtn) signInBtn.classList.add("hidden");
          if (profileInfo) profileInfo.classList.remove("hidden");
          
          if (avatar) {
            if (user.photoURL) {
              avatar.src = user.photoURL;
              avatar.classList.remove("hidden");
            } else {
              avatar.classList.add("hidden");
            }
          }

          if (displayName) {
            displayName.textContent = user.displayName || "Pilot";
          }

          // Autofill pilot name from Google name
          const pilotNameInput = document.getElementById("username-input");
          if (user.displayName) {
            const formattedName = user.displayName.substring(0, 12).toUpperCase().replace(/[^A-Z0-9_]/g, "");
            if (pilotNameInput) {
              pilotNameInput.value = formattedName;
            }
            this.username = formattedName;
            localStorage.setItem("flappy_pilot_username", formattedName);
          }
        } else {
          if (signInBtn) signInBtn.classList.remove("hidden");
          if (profileInfo) profileInfo.classList.add("hidden");
        }
      });

      // Bind login button events
      if (signInBtn) {
        signInBtn.addEventListener("click", () => {
          this.audio.playClick();
          signInWithPopup(this.auth, this.googleProvider)
            .then((result) => {
              console.log("Signed in with Google successfully!");
              this.achievements.showToast("Logged In", `Welcome, ${result.user.displayName || "Pilot"}!`);
            })
            .catch((err) => {
              console.warn("Google sign-in error:", err);
              this.achievements.showToast("Sign In Failed", "Verify setup or connection.");
            });
        });
      }

      const signOutBtn = document.getElementById("btn-google-signout");
      if (signOutBtn) {
        signOutBtn.addEventListener("click", () => {
          this.audio.playClick();
          signOut(this.auth)
            .then(() => {
              console.log("Signed out from Google.");
              this.achievements.showToast("Signed Out", "Fly safe, pilot!");
            })
            .catch((err) => {
              console.warn("Sign-out error:", err);
            });
        });
      }

    } catch (err) {
      console.warn("Firebase Auth setup error:", err);
      if (signInBtn) signInBtn.classList.add("hidden");
      if (profileInfo) profileInfo.classList.add("hidden");
    }
  }

  initEvents() {
    // 1. Controls (Jump triggered via click, touch, or Spacebar)
    const handleAction = () => {
      this.audio.resume(); // Ensure Audio Context wakes on user action
      if (this.currentState === this.STATES.PLAYING) {
        this.bird.jump();
        this.audio.playJump();
        this.particles.emitJumpSmoke(this.bird.x, this.bird.y);
      }
    };

    // Global Key Events for PC Playability
    window.addEventListener("keydown", (e) => {
      // If typing inside username field, allow normal typing, but Enter triggers start
      if (document.activeElement === document.getElementById("username-input")) {
        if (e.key === "Enter") {
          e.preventDefault();
          document.getElementById("btn-play").click();
        }
        return;
      }

      if (e.code === "Space" || e.key === "Enter") {
        e.preventDefault();
        
        if (this.currentState === this.STATES.SPLASH) {
          document.getElementById("btn-play").click();
        } else if (this.currentState === this.STATES.GAMEOVER) {
          document.getElementById("btn-restart").click();
        } else {
          handleAction();
        }
      }

      if (e.code === "KeyP" || e.key === "p" || e.key === "P") {
        e.preventDefault();
        this.togglePause();
      }
    });

    // Canvas click & touch actions for core gameplay
    this.canvas.addEventListener("mousedown", (e) => {
      if (e.button === 0) handleAction(); // left-click only
    });

    this.canvas.addEventListener("touchstart", (e) => {
      e.preventDefault();
      handleAction();
    }, { passive: false });

    // Tap/Click-to-retry on Game Over screen anywhere except buttons/leaderboards
    const gameOverScreen = document.getElementById("screen-gameover");
    const triggerRetryIfValid = (e) => {
      if (e.target.tagName !== "BUTTON" && e.target.closest("button") === null && e.target.closest("#lead-list-container") === null) {
        document.getElementById("btn-restart").click();
      }
    };
    gameOverScreen.addEventListener("mousedown", triggerRetryIfValid);
    gameOverScreen.addEventListener("touchstart", (e) => {
      // Do not preventDefault here so nested buttons still fire clicks
      triggerRetryIfValid(e);
    }, { passive: true });

    // 2. Play Buttons
    document.getElementById("btn-play").addEventListener("click", () => {
      this.audio.playClick();
      // Set username
      const inputVal = document.getElementById("username-input").value.trim().toUpperCase();
      if (inputVal) {
        this.username = inputVal.substring(0, 12);
        localStorage.setItem("flappy_pilot_username", this.username);
      }
      this.startCountdown();
    });

    // 3. Pause Screen Controls
    document.getElementById("hud-btn-pause").addEventListener("click", () => {
      this.audio.playClick();
      this.togglePause();
    });
    document.getElementById("btn-resume").addEventListener("click", () => {
      this.audio.playClick();
      this.resumeGame();
    });
    document.getElementById("btn-pause-restart").addEventListener("click", () => {
      this.audio.playClick();
      this.restartGame();
    });
    document.getElementById("btn-pause-home").addEventListener("click", () => {
      this.audio.playClick();
      this.abortToMenu();
    });

    // 4. Game Over Controls
    document.getElementById("btn-restart").addEventListener("click", () => {
      this.audio.playClick();
      this.startCountdown();
    });
    document.getElementById("btn-home").addEventListener("click", () => {
      this.audio.playClick();
      this.abortToMenu();
    });

    // 5. Settings Screen
    document.getElementById("btn-settings").addEventListener("click", () => {
      this.audio.playClick();
      this.showSettings();
    });
    document.getElementById("btn-close-settings").addEventListener("click", () => {
      this.audio.playClick();
      this.hideSettings();
    });
    
    // Toggle switches
    document.getElementById("toggle-sound").addEventListener("change", (e) => {
      this.audio.soundEnabled = e.target.checked;
      this.saveSettings();
    });
    document.getElementById("toggle-music").addEventListener("change", (e) => {
      this.audio.musicEnabled = e.target.checked;
      this.saveSettings();
      if (this.audio.musicEnabled) {
        this.audio.startMusic();
      } else {
        this.audio.stopMusic();
      }
    });

    // Theme Mode switches
    const setupThemeBtn = (id, mode) => {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", () => {
          this.audio.playClick();
          this.bg.setThemeMode(mode);
          this.updateThemeButtonsUI(mode);
          this.saveSettings();
        });
      }
    };
    setupThemeBtn("theme-btn-day", "day");
    setupThemeBtn("theme-btn-evening", "evening");
    setupThemeBtn("theme-btn-night", "night");

    // Weather manual overrides
    const setupWeatherBtn = (id, type) => {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", () => {
          this.audio.playClick();
          if (this.bg.weather) {
            this.bg.weather.setWeatherManually(type);
          }
          this.updateWeatherButtonsUI(type);
          this.saveSettings();
        });
      }
    };
    setupWeatherBtn("weather-btn-clear", "clear");
    setupWeatherBtn("weather-btn-snow", "snow");
    setupWeatherBtn("weather-btn-meteors", "meteors");

    // Leaderboard trigger
    document.getElementById("btn-show-lead").addEventListener("click", () => {
      this.audio.playClick();
      this.showGameOverLeaderboard();
    });

    // Reset Buttons
    const resetHighBtn = document.getElementById("btn-reset-high");
    resetHighBtn.addEventListener("click", () => {
      this.audio.playClick();
      localStorage.removeItem(`flappy_best_${this.username}`);
      this.achievements.showToast("Record Reset", "Pilot personal best cleared successfully.");
      const span = resetHighBtn.querySelector("span");
      const origText = span.textContent;
      span.textContent = "High Score Reset!";
      setTimeout(() => {
        span.textContent = origText;
      }, 2000);
    });

    const resetLeadBtn = document.getElementById("btn-reset-lead");
    resetLeadBtn.addEventListener("click", () => {
      this.audio.playClick();
      this.leaderboard.resetLocalCache();
      this.achievements.showToast("Cache Cleared", "Leaderboard offline cache cleared successfully.");
      const span = resetLeadBtn.querySelector("span");
      const origText = span.textContent;
      span.textContent = "Cache Cleared!";
      setTimeout(() => {
        span.textContent = origText;
      }, 2000);
    });

    // HUD Quick Mute
    document.getElementById("hud-btn-mute").addEventListener("click", () => {
      const isMutedNow = this.audio.soundEnabled;
      this.audio.soundEnabled = !isMutedNow;
      this.audio.musicEnabled = !isMutedNow;
      
      document.getElementById("toggle-sound").checked = !isMutedNow;
      document.getElementById("toggle-music").checked = !isMutedNow;

      this.updateMuteIcon(!isMutedNow);
      this.saveSettings();

      if (!isMutedNow) {
        this.audio.startMusic();
      } else {
        this.audio.stopMusic();
      }
    });
  }

  // Settings persistence
  loadSettings() {
    const sound = localStorage.getItem("flappy_setting_sound");
    const music = localStorage.getItem("flappy_setting_music");
    let theme = localStorage.getItem("flappy_setting_theme") || "day";
    if (theme === "auto") theme = "day"; // migrate legacy setting
    let weatherType = localStorage.getItem("flappy_setting_weather") || "clear";

    if (sound !== null) {
      this.audio.soundEnabled = sound === "true";
      document.getElementById("toggle-sound").checked = this.audio.soundEnabled;
    }
    if (music !== null) {
      this.audio.musicEnabled = music === "true";
      document.getElementById("toggle-music").checked = this.audio.musicEnabled;
    }

    this.bg.setThemeMode(theme);
    this.updateThemeButtonsUI(theme);
    this.updateMuteIcon(this.audio.soundEnabled);

    if (this.bg.weather) {
      this.bg.weather.setWeatherManually(weatherType);
    }
    this.updateWeatherButtonsUI(weatherType);

    if (this.audio.musicEnabled) {
      this.audio.startMusic();
    }
  }

  saveSettings() {
    localStorage.setItem("flappy_setting_sound", this.audio.soundEnabled);
    localStorage.setItem("flappy_setting_music", this.audio.musicEnabled);
    localStorage.setItem("flappy_setting_theme", this.bg.themeMode);
    if (this.bg.weather) {
      localStorage.setItem("flappy_setting_weather", this.bg.weather.manualWeatherType || "clear");
    }
  }

  updateThemeButtonsUI(mode) {
    const btnDay = document.getElementById("theme-btn-day");
    const btnEvening = document.getElementById("theme-btn-evening");
    const btnNight = document.getElementById("theme-btn-night");

    const activeClasses = ["bg-white", "text-[#0a0a14]", "border-white"];
    const inactiveClasses = ["bg-white/5", "text-white/65", "border-white/5"];

    const updateBtn = (btn, isActive) => {
      if (!btn) return;
      if (isActive) {
        btn.classList.add(...activeClasses);
        btn.classList.remove(...inactiveClasses);
      } else {
        btn.classList.remove(...activeClasses);
        btn.classList.add(...inactiveClasses);
      }
    };

    updateBtn(btnDay, mode === "day");
    updateBtn(btnEvening, mode === "evening");
    updateBtn(btnNight, mode === "night");
  }

  updateWeatherButtonsUI(type) {
    const btnClear = document.getElementById("weather-btn-clear");
    const btnSnow = document.getElementById("weather-btn-snow");
    const btnMeteors = document.getElementById("weather-btn-meteors");

    const activeClasses = ["bg-white", "text-[#0a0a14]", "border-white"];
    const inactiveClasses = ["bg-white/5", "text-white/65", "border-white/5"];

    const updateBtn = (btn, isActive) => {
      if (!btn) return;
      if (isActive) {
        btn.classList.add(...activeClasses);
        btn.classList.remove(...inactiveClasses);
      } else {
        btn.classList.remove(...activeClasses);
        btn.classList.add(...inactiveClasses);
      }
    };

    updateBtn(btnClear, type === "clear");
    updateBtn(btnSnow, type === "snow");
    updateBtn(btnMeteors, type === "meteors");
  }

  updateMuteIcon(isEnabled) {
    if (isEnabled) {
      document.getElementById("icon-unmuted").classList.remove("hidden");
      document.getElementById("icon-muted").classList.add("hidden");
    } else {
      document.getElementById("icon-unmuted").classList.add("hidden");
      document.getElementById("icon-muted").classList.remove("hidden");
    }
  }

  // View transitioning overrides
  startCountdown() {
    this.hideAllScreens();
    const screen = document.getElementById("screen-countdown");
    screen.style.opacity = "1";
    screen.style.pointerEvents = "auto";

    this.countdownTimer = 3;
    document.getElementById("countdown-text").textContent = "3";
    document.getElementById("countdown-text").style.transform = "scale(1)";
    this.countdownLastTick = Date.now();
    this.currentState = this.STATES.COUNTDOWN;

    // Prepare fresh canvas entities
    this.bird.reset();
    this.pipeManager.reset();
    this.particles.reset();
    this.score = 0;
    this.combo = 1;
    this.comboStreak = 0;
    
    this.updateHUDScore();
  }

  resumeGame() {
    this.currentState = this.STATES.PLAYING;
    this.hideAllScreens();
    document.getElementById("game-hud").style.opacity = "1";
    document.getElementById("game-hud").style.pointerEvents = "auto";
  }

  togglePause() {
    if (this.currentState === this.STATES.PLAYING) {
      this.currentState = this.STATES.PAUSED;
      this.hideAllScreens();
      const s = document.getElementById("screen-pause");
      s.style.opacity = "1";
      s.style.pointerEvents = "auto";
    } else if (this.currentState === this.STATES.PAUSED) {
      this.resumeGame();
    }
  }

  restartGame() {
    this.startCountdown();
  }

  abortToMenu() {
    this.currentState = this.STATES.SPLASH;
    this.hideAllScreens();
    document.getElementById("screen-splash").style.opacity = "1";
    document.getElementById("screen-splash").style.pointerEvents = "auto";
  }

  showSettings() {
    const panel = document.getElementById("panel-settings");
    panel.classList.remove("translate-y-full");
    panel.classList.add("translate-y-0");
  }

  hideSettings() {
    const panel = document.getElementById("panel-settings");
    panel.classList.remove("translate-y-0");
    panel.classList.add("translate-y-full");
  }

  showGameOverLeaderboard() {
    this.currentState = this.STATES.GAMEOVER;
    this.hideAllScreens();
    const overScreen = document.getElementById("screen-gameover");
    overScreen.style.opacity = "1";
    overScreen.style.pointerEvents = "auto";

    // Setup HUD scores
    const best = this.leaderboard.getLocalBestScore(this.username);
    document.getElementById("go-score").textContent = this.score;
    document.getElementById("go-best").textContent = Math.max(best, this.score);
    document.getElementById("go-rank").textContent = this.leaderboard.getRank(this.score);

    if (this.score > best && best > 0) {
      document.getElementById("badge-new-best").classList.remove("hidden");
    } else {
      document.getElementById("badge-new-best").classList.add("hidden");
    }
  }

  hideAllScreens() {
    document.getElementById("screen-splash").style.opacity = "0";
    document.getElementById("screen-splash").style.pointerEvents = "none";
    document.getElementById("screen-countdown").style.opacity = "0";
    document.getElementById("screen-countdown").style.pointerEvents = "none";
    document.getElementById("screen-pause").style.opacity = "0";
    document.getElementById("screen-pause").style.pointerEvents = "none";
    document.getElementById("screen-gameover").style.opacity = "0";
    document.getElementById("screen-gameover").style.pointerEvents = "none";
    document.getElementById("game-hud").style.opacity = "0";
    document.getElementById("game-hud").style.pointerEvents = "none";
  }

  // Score HUD updates
  updateHUDScore() {
    document.getElementById("hud-score").textContent = this.score;
    const comboCont = document.getElementById("hud-combo-container");
    if (this.combo > 1) {
      document.getElementById("hud-combo").textContent = this.combo;
      comboCont.style.opacity = "1";
      comboCont.style.transform = "scale(1)";
    } else {
      comboCont.style.opacity = "0";
      comboCont.style.transform = "scale(0.75)";
    }
  }

  // Populate HTML Leaderboard lists (Scrollable glass panel)
  populateLeaderboardUI(scores) {
    const container = document.getElementById("lead-list-container");
    container.innerHTML = "";

    if (scores.length === 0) {
      container.innerHTML = `<div class="text-center text-slate-500 py-6">No pilots logged. Be the first!</div>`;
      return;
    }

    scores.forEach((entry, idx) => {
      const isCurrentPlayer = entry.username === this.username;
      const rankText = idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : `#${idx + 1}`;
      
      const item = document.createElement("div");
      item.className = `flex items-center justify-between py-1.5 px-3 rounded-xl border transition-all ${
        isCurrentPlayer
          ? "bg-white/10 border-white/20 text-white shadow-[0_0_8px_rgba(255,255,255,0.1)] font-black"
          : "bg-white/3 border-transparent text-slate-300"
      }`;

      item.innerHTML = `
        <div class="flex items-center gap-2">
          <span class="w-6 text-left">${rankText}</span>
          <span class="truncate max-w-[130px] tracking-wider uppercase">${entry.username}</span>
        </div>
        <div class="flex items-center gap-1.5 font-bold">
          <span class="text-xs text-white/40">Score</span>
          <span class="${isCurrentPlayer ? 'text-white' : 'text-white/80'}">${entry.score}</span>
        </div>
      `;

      container.appendChild(item);
    });
  }

  // Collision Logic
  checkCollisions() {
    const b = this.bird;
    // Use an accurate and balanced realistic hitbox radius (tight and authentic)
    const hitRadius = b.radius * 0.82;

    // Ceiling and Ground bounds
    if (b.y - hitRadius < 0) {
      this.triggerGameOver();
      return;
    }
    if (b.y + hitRadius >= this.bg.groundY) {
      this.triggerGameOver();
      return;
    }

    // Pipes Collisions
    for (const p of this.pipeManager.pipes) {
      // Fast bounding box pre-checks using the forgiving hitRadius
      if (b.x + hitRadius > p.x && b.x - hitRadius < p.x + p.width) {
        
        // Detailed top pipe rect collision
        const inTopPipe = b.y - hitRadius < p.gapY;
        // Detailed bottom pipe rect collision
        const inBottomPipe = b.y + hitRadius > p.gapY + p.gapSize;

        if (inTopPipe || inBottomPipe) {
          this.triggerGameOver();
          return;
        }
      }
    }
  }

  triggerGameOver() {
    this.audio.playCollision();
    this.audio.playGameOver();
    
    this.currentState = this.STATES.GAMEOVER;
    this.particles.emitCollisionBurst(this.bird.x, this.bird.y);

    // Save final scores (handles duplicates, online snapshot sync takes care of the rest)
    this.leaderboard.saveScore(this.username, this.score);

    // Transition overlay with slight delay for dramatic particle effect viewing
    setTimeout(() => {
      if (this.currentState === this.STATES.GAMEOVER) {
        this.showGameOverLeaderboard();
      }
    }, 1100);
  }

  // Game Score Increment
  passPipe(pipe) {
    pipe.passed = true;
    
    // Check pipe type points
    let pointsGained = 1;
    if (pipe.isGolden) {
      pointsGained = 5;
      this.particles.emitGoldenSparkles(this.bird.x, this.bird.y);
      this.achievements.unlock("golden_fortune");
    }

    // Apply multiplier to normal / golden points
    const multiplierScore = pointsGained * this.combo;
    this.score += multiplierScore;

    this.audio.playPoint();
    this.updateHUDScore();

    // Achievements milestone updates
    this.achievements.checkScoreMilestone(this.score);
    if (this.bg.isNight()) {
      this.achievements.unlock("night_owl");
    }

    // Combo escalation logic: every 3 consecutive passes increments multiplier
    this.comboStreak++;
    if (this.comboStreak >= 3) {
      this.combo = Math.min(5, this.combo + 1); // Max combo capped at x5
      this.comboStreak = 0;
      this.updateHUDScore();
    }
  }

  // Main Loop logic (Runs at 60 FPS requestAnimationFrame)
  loop() {
    requestAnimationFrame(() => this.loop());

    const now = performance.now();
    if (!this.lastTime) this.lastTime = now;
    let elapsed = now - this.lastTime;
    this.lastTime = now;

    // Cap elapsed to avoid leaps on page hide / background tab
    if (elapsed > 100) elapsed = 16.666;

    // Normalize to 60 FPS (dt = 1.0 at 60 FPS)
    const dt = elapsed / 16.666;

    this.update(dt);
    this.draw();
  }

  update(dt = 1) {
    const isPlaying = this.currentState === this.STATES.PLAYING;
    
    // 1. Scene updates
    this.bg.update(this.pipeManager.speed, isPlaying, dt);
    this.bird.update(isPlaying, dt);
    this.pipeManager.update(this.score, isPlaying, dt);
    this.particles.update(dt);

    // 2. Countdown handling
    if (this.currentState === this.STATES.COUNTDOWN) {
      const now = Date.now();
      const delta = now - this.countdownLastTick;
      
      // Animate size scaling down each second
      const scale = Math.max(0.4, 1 - (delta / 1000) * 0.6);
      document.getElementById("countdown-text").style.transform = `scale(${scale})`;

      if (delta >= 1000) {
        this.countdownTimer--;
        this.countdownLastTick = now;
        
        if (this.countdownTimer > 0) {
          document.getElementById("countdown-text").textContent = this.countdownTimer;
          this.audio.playClick();
        } else if (this.countdownTimer === 0) {
          document.getElementById("countdown-text").textContent = "GO!";
          this.audio.playClick();
        } else {
          // Go! finishes, resume playing
          this.resumeGame();
        }
      }
    }

    // 3. Collision and Scoring updates
    if (isPlaying) {
      this.checkCollisions();

      // Check pipe boundaries passed
      this.pipeManager.pipes.forEach(pipe => {
        if (!pipe.passed && pipe.x + pipe.width / 2 < this.bird.x) {
          this.passPipe(pipe);
        }
      });
    }
  }

  draw() {
    // Clear canvas
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    // Render layers
    this.bg.draw(this.ctx);
    this.pipeManager.draw(this.ctx);
    this.bird.draw(this.ctx);
    this.particles.draw(this.ctx);

    // Render Weather Overlay on top of gameplay layers
    if (this.bg.weather) {
      this.bg.weather.draw(this.ctx, this.bg.themeMode);
    }

    // Screen specific visual decorations
    if (this.currentState === this.STATES.SPLASH) {
      // Draw flying bird hover shadow or simple indicator
    }
  }
}

// Instantiate and start game runtime
window.addEventListener("load", () => {
  new Game();
});
