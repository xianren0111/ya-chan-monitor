'use strict';

module.exports = {
  appId: 'ai.qwenwork.yachan.cardstudio',
  productName: 'Telegram Card Studio',
  extraMetadata: {
    name: 'yachan-card-studio', productName: 'Telegram Card Studio',
    description: 'Standalone post-link to Telegram image card generator', main: 'src/card-studio/main.js',
  },
  directories: { output: 'dist/card-studio' },
  files: [
    'src/card-studio/**/*', 'src/core/**/*', 'src/adapters/**/*',
    'src/main/browserSession.js', 'src/main/telegramCard.js', 'assets/icon.png', 'package.json',
  ],
  win: {
    target: ['portable', 'zip'], icon: 'assets/icon.png', signAndEditExecutable: false,
    artifactName: 'telegram-card-studio-${version}-win-${arch}.${ext}',
  },
  portable: { artifactName: 'telegram-card-studio-${version}-portable.exe', requestExecutionLevel: 'user' },
  asar: true,
  electronDist: 'node_modules/electron/dist',
};
