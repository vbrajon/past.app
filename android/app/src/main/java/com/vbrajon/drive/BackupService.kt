package com.vbrajon.drive

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder

/** Keeps the process alive while JS crypto runs a backup. Crypto stays in the page. */
class BackupService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val mgr = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            mgr.createNotificationChannel(NotificationChannel("backup", "Drive backup", NotificationManager.IMPORTANCE_LOW))
        }
        val n = Notification.Builder(this, "backup")
            .setContentTitle("Drive")
            .setContentText(intent?.getStringExtra("title") ?: "Backup in progress")
            .setSmallIcon(R.drawable.ic_drive)
            .setOngoing(true)
            .build()
        startForeground(1, n)
        return START_STICKY
    }
}
