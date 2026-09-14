module.exports = {
  apps: [
    {
      name: 'tonmagood-bot',
      script: './index.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};