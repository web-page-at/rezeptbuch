# Rezeptbuch

Rezepte, Speiseplan und Einkaufsliste für den Haushalt, als Web-App für iPhone, iPad und Android.

## Installieren

1. Die Adresse der App in Safari öffnen (am Android-Handy in Chrome).
2. **iPhone/iPad:** auf „Teilen“ (Quadrat mit Pfeil) und dann auf „Zum Home-Bildschirm“ tippen.
   **Android:** Menü ⋮ und dann „App installieren“.
3. Rezeptbuch startet jetzt wie eine App im Vollbild und funktioniert auch ohne Internet.

## Gemeinsamer Haushalt

Unter **Haushalt** auf „Gemeinsamen Haushalt erstellen“ tippen und die anderen über „Jemanden einladen“ per Link einladen. Danach sehen alle dieselben Rezepte, Pläne und Listen, und Änderungen erscheinen sofort auf allen Handys. Es braucht kein Konto.

Der Abgleich läuft über [Supabase](https://supabase.com) (kostenloser Tarif, Server in der EU). Nur Mitglieder mit dem Einladungscode sehen die Daten eines Haushalts. Den Aufbau der Datenbank samt Zugriffsregeln enthält [supabase/setup.sql](supabase/setup.sql).

## Datenschutz

- Alle Daten liegen im Speicher des Handys und, wenn ein gemeinsamer Haushalt eingerichtet ist, zusätzlich bei Supabase. Es gibt keine Konten, keine Werbung und kein Tracking.
- **Texterkennung:** Fotos werden direkt auf dem Gerät gelesen, mit [Tesseract](https://github.com/naptha/tesseract.js) (Apache-2.0). Beim ersten Scan lädt die App die Texterkennung und die deutsche Sprachdatei einmalig aus dem Internet (jsDelivr, projectnaptha). Die Fotos selbst werden nicht hochgeladen.
