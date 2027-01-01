# ML Kit builds its components by reflection. R8 (AGP 9) strips those
# constructors, and the release build then crashes opening the scanner.
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
