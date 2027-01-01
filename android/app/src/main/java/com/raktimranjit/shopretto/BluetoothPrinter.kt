package com.raktimranjit.shopretto

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.Intent
import android.provider.Settings
import java.util.UUID
import java.util.concurrent.Executors

/**
 * ESC/POS receipts to a paired Bluetooth printer over the serial port profile,
 * which is what 58 mm and 80 mm thermal printers speak. BLE-only printers are
 * not covered. The caller must hold BLUETOOTH_CONNECT.
 */
@SuppressLint("MissingPermission")
class BluetoothPrinter(private val activity: Activity) {
    private val prefs = activity.getSharedPreferences("printer", Context.MODE_PRIVATE)
    private val adapter: BluetoothAdapter? = activity.getSystemService(BluetoothManager::class.java)?.adapter
    // One job at a time: two receipts must not interleave on the wire.
    private val queue = Executors.newSingleThreadExecutor()

    fun pick(done: (String?) -> Unit) {
        val bluetooth = adapter
        if (bluetooth == null || !bluetooth.isEnabled) {
            activity.startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
            return done(null)
        }
        val paired = bluetooth.bondedDevices.sortedBy { it.name ?: it.address }
        val names = paired.map { "${it.name ?: "Unnamed"}  ${it.address}" }.toTypedArray()
        AlertDialog.Builder(activity)
            .setTitle(if (names.isEmpty()) "Pair the printer in Bluetooth settings first" else "Receipt printer")
            .setItems(names) { _, i ->
                prefs.edit().putString("address", paired[i].address).apply()
                done(paired[i].name ?: paired[i].address)
            }
            .setNeutralButton("Pair a printer") { _, _ ->
                activity.startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
                done(null)
            }
            .setNegativeButton("Cancel") { _, _ -> done(null) }
            .setOnCancelListener { done(null) }
            .show()
    }

    /** `done` gets null on success, or what went wrong. */
    fun print(data: ByteArray, done: (String?) -> Unit) {
        val address = prefs.getString("address", null)
        if (address == null) return pick { name -> if (name == null) done("No printer chosen") else print(data, done) }
        queue.execute { done(send(address, data)) }
    }

    private fun send(address: String, data: ByteArray): String? = try {
        val bluetooth = adapter
        if (bluetooth == null || !bluetooth.isEnabled) "Turn Bluetooth on"
        else {
            bluetooth.getRemoteDevice(address).createRfcommSocketToServiceRecord(SERIAL_PORT).use { socket ->
                socket.connect()
                val out = socket.outputStream
                // Small chunks with a pause: cheap printers have tiny buffers.
                var i = 0
                while (i < data.size) {
                    out.write(data, i, minOf(512, data.size - i))
                    out.flush()
                    i += 512
                    Thread.sleep(20)
                }
                // Closing at once can cut off the end of the receipt.
                Thread.sleep(400)
            }
            null
        }
    } catch (e: SecurityException) {
        "Allow Bluetooth to print receipts"
    } catch (e: Exception) {
        "Could not print: check that the printer is on and in range (${e.message})"
    }

    private companion object {
        val SERIAL_PORT: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
    }
}
