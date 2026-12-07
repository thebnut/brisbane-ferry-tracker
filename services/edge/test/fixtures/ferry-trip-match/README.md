# F-01 ferry trip-match fixtures (7 Dec 2026)

Real TransLink SEQ ferry feeds captured at 16:25 AEST on Monday 7 December 2026 (feed header 16:25:10), used by
`test/ferry-trip-match.test.ts`.

- `TripUpdates.pb`, `VehiclePositions.pb`: the raw GTFS-RT protobufs, unchanged.
- `stops.txt`: every ferry platform stop of the day (`location_type` 0), id, name and coordinates only.
- `trips.txt`, `stop_times.txt`: the trips of service `BCC 26_27-44482` (Monday to Thursday, 7 Dec 2026) that call
  at Riverside (317590) or South Bank (321666) with any stop time between 14:30 and 19:30 (routes F1, F11, F23),
  trimmed to the columns the test reads.

What they show: Mianjin II's trip 39404298 (Riverside 16:08) stated +46 min at every stop while its GPS was at New
Farm Park; Kuluwin and Mahreel both claiming trip 39404180 (+48 min); trip 39404259 (starts 16:45) predicted 13 min
early at Riverside before it had started.
