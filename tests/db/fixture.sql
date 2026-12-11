-- 実 DB のテスト層を確かめるための見本。
CREATE TABLE sample_reservations (
  performance_id integer NOT NULL,
  seat_id integer NOT NULL,
  UNIQUE (performance_id, seat_id)
);
