package main

import (
	"fmt"
	"strings"

	"tailscale.com/feature/featuretags"
)

func main() {
	keep := []featuretags.FeatureTag{
		"c2n",
		"dns",
		"health",
		"ipnbus",
		"netstack",
		"useexitnode",
	}
	for _, ft := range keep {
		if _, ok := featuretags.Features[ft]; !ok {
			panic(fmt.Sprintf("unknown feature tag %q", ft))
		}
	}
	fmt.Print(strings.Join(featuretags.MinTags(keep...), ","))
}
