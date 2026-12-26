package com.nick.bridge

/**
 * No sound effects. None.
 *
 * Nick used to chime when the name was heard and again when the command was taken. Then it
 * used one synthesised chime at the start of a request. Both were wrong for the same reason:
 * a voice assistant that beeps is a machine announcing itself, and the person asked twice to
 * have it removed. Gemini Live makes no sound but the voice, and that is the whole rule here.
 *
 * A press on a button may confirm itself with a haptic, which is felt, not heard. Everything
 * else — start, done, failure — is words.
 */
object Sounds {
    fun setVolume(percent: Int) = Unit
    fun start() = Unit
    fun wake() = Unit
    fun done() = Unit
    fun failed() = Unit
    fun preview() = Unit
    fun release() = Unit
}
