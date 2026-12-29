module.exports = {
  apps: [
    {
      name: 'xterm-web',
      script: 'server.js',
      cwd: '/home/ubuntu/.gemini/antigravity-cli/scratch/xterm-web',
      interpreter: '/home/ubuntu/.nvm/versions/node/v22.22.3/bin/node',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
