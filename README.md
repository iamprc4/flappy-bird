# 🎮 Neon Flap Arcade

A modern, feature-rich Flappy Bird arcade game with stunning visuals, procedural audio, dynamic weather systems, and real-time online leaderboards.

![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)
![React](https://img.shields.io/badge/React-19.0.1-61dafb.svg)
![Firebase](https://img.shields.io/badge/Firebase-12.15.0-ffca28.svg)
![Vite](https://img.shields.io/badge/Vite-6.2.3-646cff.svg)

## ✨ Features

### 🎨 Visual Experience
- **Arcade Cabinet Design**: Retro-inspired neon-themed UI with glassmorphic effects
- **Dynamic Day/Night Cycle**: Three atmospheric modes (Morning, Evening, Night)
- **Advanced Weather System**: 
  - Clear Breeze with floating atmospheric particles
  - Cosmic Snow Flurry with realistic snowfall physics
  - Meteor Shower with shooting star effects
- **Smooth Animations**: Hardware-accelerated canvas rendering
- **Responsive Design**: Optimized for desktop and mobile devices

### 🎵 Audio System
- **Procedural Sound Synthesis**: Web Audio API-powered sound effects
- **Dynamic BGM**: Chiptune-style background music with chord progressions
- **Sound Effects**: 
  - Jump sound with pitch sweep
  - Point collection with double-beep
  - Collision with descending sawtooth wave
  - Achievement unlock fanfare
  - Game over melody

### 🏆 Leaderboard System
- **Real-time Firebase Integration**: Live global leaderboard updates
- **Offline Support**: Local storage fallback with automatic sync
- **Google Authentication**: Secure player identity with profile pictures
- **Conflict Resolution**: Intelligent score deduplication and ranking
- **Top 10 Pilots**: Real-time display of highest scores

### 🎯 Gameplay Features
- **Score System**: Points awarded for passing pipes
- **Combo Multipliers**: Consecutive successful passes increase score
- **Achievement System**: Unlock badges for milestones
- **Personal Best Tracking**: Local and cloud-synced high scores
- **Pause/Resume**: Full game state control
- **Smooth Physics**: Realistic gravity and momentum

### ⚙️ Customization
- **Theme Selection**: Choose between Day, Evening, and Night modes
- **Weather Control**: Manually select weather effects
- **Audio Controls**: Toggle sound effects and music independently
- **Settings Panel**: Comprehensive in-game configuration

## 🚀 Getting Started

### Prerequisites

- Node.js (v16 or higher)
- npm or yarn
- Firebase account (for online leaderboard features)

### Installation

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd flappy-bird
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Configure Firebase (Optional)**
   
   For online leaderboard functionality, set up Firebase:
   
   - Create a Firebase project at [Firebase Console](https://console.firebase.google.com/)
   - Enable Firestore Database
   - Enable Google Authentication
   - Copy your Firebase configuration
   
   Create a `.env` file based on `.env.example`:
   ```bash
   cp .env.example .env
   ```
   
   Fill in your Firebase credentials:
   ```env
   VITE_FIREBASE_API_KEY=your_api_key
   VITE_FIREBASE_AUTH_DOMAIN=your_auth_domain
   VITE_FIREBASE_PROJECT_ID=your_project_id
   VITE_FIREBASE_STORAGE_BUCKET=your_storage_bucket
   VITE_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
   VITE_FIREBASE_APP_ID=your_app_id
   ```

4. **Run the development server**
   ```bash
   npm run dev
   ```
   
   The game will be available at `http://localhost:3000`

5. **Build for production**
   ```bash
   npm run build
   ```

## 🎮 How to Play

### Controls
- **Desktop**: 
  - `SPACE` - Jump
  - `Click` - Jump
  - `P` - Pause
  - `M` - Mute

- **Mobile**: 
  - `Tap anywhere` - Jump

### Objective
- Navigate the bird through pipes without collision
- Score points by passing through pipe gaps
- Build combos for score multipliers
- Compete on the global leaderboard

## 🏗️ Project Structure

```
flappy-bird/
├── assets/              # Game assets (images, fonts)
├── src/                 # React source files
│   ├── App.tsx         # React app component
│   ├── main.tsx        # Entry point
│   └── index.css       # Global styles
├── index.html          # Main HTML file with game UI
├── script.js           # Core game engine
│   ├── LeaderboardManager    # Firebase & offline sync
│   ├── AudioSystem           # Procedural sound synthesis
│   ├── WeatherSystem         # Particle-based weather
│   └── BackgroundManager     # Day/night cycle & scenery
├── style.css           # Game styling
├── firebase-applet-config.json  # Firebase configuration
├── firestore.rules     # Firestore security rules
├── package.json        # Dependencies and scripts
├── vite.config.ts      # Vite configuration
└── tsconfig.json       # TypeScript configuration
```

## 🛠️ Technology Stack

### Frontend
- **React 19** - UI framework
- **TypeScript** - Type-safe development
- **Vite** - Build tool and dev server
- **Tailwind CSS 4** - Utility-first styling
- **Canvas API** - Game rendering

### Backend & Services
- **Firebase Firestore** - Real-time database
- **Firebase Authentication** - Google sign-in
- **Web Audio API** - Procedural sound generation

### Additional Libraries
- **Lucide React** - Icon library
- **Motion** - Animation library
- **Express** - Backend server support

## 📱 Firebase Integration

### Firestore Structure
```
leaderboard/
  ├── {username}/
  │   ├── username: string
  │   ├── score: number
  │   ├── timestamp: number
```

### Security Rules
The included `firestore.rules` file ensures:
- Users can only read leaderboard entries
- Only authenticated users can write their own scores
- Score validation and deduplication

### Offline Support
- Local storage caching of leaderboard data
- Automatic sync queue for offline scores
- Seamless reconnection and conflict resolution

## 🎨 Customization Guide

### Adding New Themes
Edit `BackgroundManager` in `script.js`:
```javascript
setThemeMode(mode) {
  // Add new theme color gradients
  this.themeMode = mode;
  // Define custom sky colors
}
```

### Adding New Weather Effects
Extend `WeatherSystem` class:
```javascript
initWeatherParticles() {
  // Define new particle types and behaviors
}
```

### Modifying Audio
Customize sounds in `AudioSystem`:
```javascript
playCustomSound() {
  // Use Web Audio API to create new sounds
}
```

## 📊 Performance

- **Target FPS**: 60
- **Canvas Resolution**: 480x800
- **Particle System**: Optimized for 50+ simultaneous particles
- **Firebase Latency**: ~100ms for leaderboard updates
- **Offline Mode**: Full gameplay functionality without internet

## 🔧 Scripts

```bash
# Development
npm run dev          # Start dev server on port 3000

# Production
npm run build        # Build for production
npm run preview      # Preview production build

# Maintenance
npm run clean        # Remove build artifacts
npm run lint         # Type check with TypeScript
```

## 🐛 Known Issues & Limitations

- Hot Module Replacement (HMR) is disabled in AI Studio environments to prevent flickering during agent edits
- Mobile devices may experience slight audio latency due to browser limitations
- Leaderboard is limited to top 10 players for performance

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

## 📄 License

This project is licensed under the Apache License 2.0 - see the LICENSE file for details.

## 🙏 Acknowledgments

- Original Flappy Bird game concept by Dong Nguyen
- Procedural audio inspired by classic arcade sound design
- Neon aesthetic inspired by synthwave and cyberpunk art
- Community feedback and testing

## 📞 Support

For issues, questions, or suggestions:
- Open an issue on GitHub
- Check existing documentation
- Review Firebase setup guide

## 🎯 Roadmap

- [ ] Power-ups and special abilities
- [ ] Multiple bird skins/characters
- [ ] Daily challenges and missions
- [ ] Global tournaments and seasons
- [ ] Social sharing features
- [ ] Mobile app versions (iOS/Android)
- [ ] Multiplayer race mode
- [ ] Custom pipe themes

---

**Built with ❤️ using React, Firebase, and Web Audio API**

*Enjoy your flight, Pilot!* 🚀
