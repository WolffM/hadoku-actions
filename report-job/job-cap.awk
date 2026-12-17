# The timeout-minutes of the job a report-job step reports, read from the
# workflow file that defines it.
#
#   awk -v job=<job id> -v name=<the step's job-name> -f job-cap.awk workflow.yml
#
# Prints "<minutes>\t<job id the cap belongs to>" and exits 0, or prints a
# reason on stderr and exits 1. report-job runs it when a job was cancelled and
# its caller passed no `timeout-minutes` (hadoku-actions#14).
#
# WHOSE CAP. A reporter whose `outcome:` is `needs.<x>.result` reports job <x>,
# so <x>'s cap is the one a timeout ran on; any other reporter reports the job
# it is a step of. A job that declares none gets GitHub's own 360.
#
# NOT A YAML PARSER, on purpose: the action runs before any setup step, on
# runners that promise bash, curl and jq and nothing else. It reads block
# style by indentation, which is how every workflow in the fleet is written,
# and REFUSES what it cannot read rather than guessing: a wrong cap turns a
# superseded run into a failure that pages. So it answers only for a job that
# really holds a report-job step, and never for a cap written as an expression.

function indent_of(s) { match(s, /^ */); return RLENGTH }

function significant(s) { return s !~ /^[ \t]*(#.*)?$/ }

# The scalar after `key:` — trailing comment and one pair of quotes dropped.
function value_of(s) {
	sub(/^[^:]*:[ \t]*/, "", s)
	sub(/[ \t]+#.*$/, "", s)
	sub(/[ \t]+$/, "", s)
	if (s ~ /^".*"$/ || s ~ /^'.*'$/) s = substr(s, 2, length(s) - 2)
	return s
}

function key_of(s) {
	sub(/^[ \t]*(-[ \t]+)?/, "", s)
	sub(/[ \t]*:.*$/, "", s)
	if (s ~ /^".*"$/ || s ~ /^'.*'$/) s = substr(s, 2, length(s) - 2)
	return s
}

function fail(why) { print why > "/dev/stderr"; exit 1 }

{ sub(/\r$/, ""); line[NR] = $0 }

END {
	for (i = 1; i <= NR; i++) if (line[i] ~ /^jobs:[ \t]*(#.*)?$/) break
	if (i > NR) fail("no block-style `jobs:` in the workflow file")

	# Each job's first and last line. The first significant line under `jobs:`
	# sets the indent every job id sits at.
	jobs_indent = -1
	current = ""
	for (i++; i <= NR; i++) {
		if (!significant(line[i])) continue
		ind = indent_of(line[i])
		if (ind == 0) break
		if (jobs_indent < 0) jobs_indent = ind
		if (ind == jobs_indent) {
			current = key_of(line[i])
			first[current] = i + 1
		}
		if (current != "") last[current] = i
	}

	if (!(job in first)) fail("no job `" job "` in the workflow file")

	# The report-job steps of this job, each with its job-name and outcome.
	child_indent = -1
	steps_at = 0
	for (i = first[job]; i <= last[job]; i++) {
		if (!significant(line[i])) continue
		if (child_indent < 0) child_indent = indent_of(line[i])
		if (indent_of(line[i]) == child_indent && key_of(line[i]) == "steps") { steps_at = i; break }
	}
	if (!steps_at) fail("job `" job "` has no steps in the workflow file")

	# A step is a `- ` line at the list's indent and everything deeper after it.
	# The list may sit at the indent of `steps:` itself, so it ends at the first
	# line that is shallower, or as shallow and not a list item.
	steps_indent = -1
	nsteps = 0
	this = 0
	outcome_indent = -1
	for (i = steps_at + 1; i <= last[job]; i++) {
		if (!significant(line[i])) continue
		ind = indent_of(line[i])
		item = (line[i] ~ /^ *- /)
		if (steps_indent < 0) {
			if (!item) fail("job `" job "` has no block-style steps")
			steps_indent = ind
		}
		if (ind < steps_indent || (ind == steps_indent && !item)) break
		if (ind == steps_indent) {
			this++
			reports[this] = 0
			step_name[this] = ""
			step_outcome[this] = ""
			outcome_indent = -1
		}
		# A folded or multi-line `outcome:` carries on while the lines stay deeper.
		if (outcome_indent >= 0 && ind > outcome_indent) { step_outcome[this] = step_outcome[this] " " line[i]; continue }
		outcome_indent = -1
		k = key_of(line[i])
		if (k == "uses" && value_of(line[i]) ~ /(^|\/)report-job(@.*)?$/) reports[this] = 1
		if (k == "job-name") step_name[this] = value_of(line[i])
		if (k == "outcome") { step_outcome[this] = line[i]; outcome_indent = ind }
	}
	for (s = 1; s <= this; s++) {
		if (!reports[s]) continue
		nsteps++
		step_name[nsteps] = step_name[s]
		step_outcome[nsteps] = step_outcome[s]
	}
	if (nsteps == 0) fail("job `" job "` has no report-job step in the workflow file")

	for (s = 1; s <= nsteps; s++) {
		text = step_outcome[s]
		target[s] = job
		found = 0
		while (match(text, /needs\.[A-Za-z0-9_-]+\.result/)) {
			one = substr(text, RSTART + 6, RLENGTH - 13)
			if (found && one != target[s]) fail("a report-job step of `" job "` reports more than one needed job")
			target[s] = one
			found = 1
			text = substr(text, RSTART + RLENGTH)
		}
	}

	# One report-job step is the rule. With several, the one whose job-name is
	# this step's; failing that they must all report the same job.
	pick = 0
	if (nsteps > 1 && name != "") {
		for (s = 1; s <= nsteps; s++) if (step_name[s] == name) pick = pick ? -1 : s
	}
	if (pick <= 0) {
		pick = 1
		for (s = 2; s <= nsteps; s++)
			if (target[s] != target[1]) fail("job `" job "` has " nsteps " report-job steps reporting different jobs, and none is named `" name "`")
	}
	reported = target[pick]
	if (!(reported in first)) fail("no job `" reported "` in the workflow file")

	cap = "360"
	child_indent = -1
	for (i = first[reported]; i <= last[reported]; i++) {
		if (!significant(line[i])) continue
		ind = indent_of(line[i])
		if (child_indent < 0) child_indent = ind
		if (ind == child_indent && key_of(line[i]) == "timeout-minutes") { cap = value_of(line[i]); break }
	}
	if (cap !~ /^[1-9][0-9]*$/) fail("job `" reported "` has timeout-minutes `" cap "`, which is not a plain number of minutes")

	printf "%s\t%s\n", cap, reported
}
