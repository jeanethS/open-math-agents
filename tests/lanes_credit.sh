# The same four-file claim in test_lanes_api_land.sh and test_lanes_main_rest.sh.
# A retry can leave a perfectly good commit off main, or another writer can land after ours.
check_lane_credit() {
  local c=$1 at
  [[ -n $c && $c != *$'\n'* ]] || { fail "$what: expected one site landing on main: $(tail -4 "$fx/err")"; return; }
  at=$(o log -1 --format=%ct "$c")
  [[ $(o log -1 --format=%B "$c" | awk '/^Receipt: / {print $2}' | sort) == $'1\n2\n3\n4' ]] || fail "$what: receipts on $c"
  jq -se --arg c "$c" --argjson at "$at" '
    (map(.seq) | sort) == [1,2,3,4] and all(.outcome == "landed" and .sha == $c and .committedAt == ($at | todate))
  ' "$MOCK_SITE/reports.log" > /dev/null || fail "$what: expected all four landing reports for $c"

  # Only proof 2 lands with its new statement. Its credit waits 48 hours.
  jq -se --arg c "$c" --argjson at "$at" '
    (map(.receipt) | sort) == [1,3,4] and all(.mergeSha == $c and .status == "added" and .mergedAt == ($at | todate))
  ' "$MOCK_SITE/verdicts.log" > /dev/null || fail "$what: expected one credit each for 1, 3 and 4 on $c"
  jq -se --argjson at "$at" '
    (map([.seq, .credit, .due]) | sort) ==
      [[1,"ok",null], [2,"held",($at + 48 * 3600 | todate)], [3,"ok",null], [4,"ok",null]]
  ' "$MOCK_SITE/credits.log" > /dev/null || fail "$what: expected only receipt 2 held for 48 hours"
}
